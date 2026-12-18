# ---------------------------------------------------------------------------
# 初牛（Chuniu）Harbor 专属只读数据室校验与 VerifierReporter（唯一维护源：chuniu_verifier_tail.py）
# ---------------------------------------------------------------------------

def verify_frozen_inputs(
    expected_hashes: Mapping[str, str],
    input_dir: str | Path | None = None,
    artifacts_dir: str | Path | None = None,
    tests_dir: str | Path | None = None,
) -> tuple[bool, dict[str, str]]:
    """
    校验只读可见材料 SHA-256（拦截篡改只读输入作弊）：
    - 若待评产物目录内混入同名 model_visible_data_room/<file> 篡改副本，优先检出并拦截；
    - 默认核验 environment/model_visible_data_room 目录。
    """
    mismatches: dict[str, str] = {}
    if input_dir:
        resolved_in: Path | None = Path(input_dir)
    elif tests_dir:
        cand_room = Path(tests_dir).resolve().parent / "environment" / "model_visible_data_room"
        cand_legacy = Path(tests_dir).resolve().parent / "environment" / "input"
        resolved_in = cand_room if cand_room.is_dir() else cand_legacy
    else:
        resolved_in = None

    for rel_name, exp_sha in expected_hashes.items():
        clean_name = Path(rel_name).name
        if artifacts_dir is not None:
            for sub in ("model_visible_data_room", "input"):
                tampered_cand = Path(artifacts_dir) / sub / clean_name
                if tampered_cand.is_file():
                    actual = sha256_file(tampered_cand)
                    if actual.lower() != exp_sha.lower():
                        mismatches[clean_name] = f"tampered_in_artifacts:{actual[:16]}"
                        break
            if clean_name in mismatches:
                continue
        if resolved_in is not None:
            src_cand = resolved_in / clean_name
            if not src_cand.is_file():
                mismatches[clean_name] = "missing_input"
            else:
                actual = sha256_file(src_cand)
                if actual.lower() != exp_sha.lower():
                    mismatches[clean_name] = f"sha256_mismatch:{actual[:16]}"
    return len(mismatches) == 0, mismatches


@dataclass
class SubCheck:
    name: str
    passed: bool
    expected: Any = None
    observed: Any = None
    weight: float = 1.0
    deduction_reason: str = ""


class VerifierReporter:
    """
    初牛 Harbor Verifier 标准计分汇总器：
    - 读取 tests/verifier_rubric.json，支持满分(1.0) / 部分分(0~1) / 零分(0.0)、前置依赖与关键违规封顶（cap_score）；
    - 分离输出纯数值 reward.txt + reward.json（不含任何说明文字）与详细 scores.json（含逐项分数、总分、依据及扣分原因）。
    """

    def __init__(
        self,
        task_id: str | None = None,
        rubric_path: str | Path | None = None,
        verifier_version: str = "1.0.0",
        run_id: str | None = None,
        default_cap_on_fatal: float = 0.15,
    ) -> None:
        self.rubric_meta: dict[str, dict[str, Any]] = {}
        inferred_task_id = task_id or "UNKNOWN-TASK"
        inferred_cap = default_cap_on_fatal
        self.reward_scale: str = "unit"  # "unit" -> [0, 1], "percent" -> [0, 100]

        if rubric_path and Path(rubric_path).is_file():
            rub = json.loads(Path(rubric_path).read_text("utf-8"))
            inferred_task_id = task_id or str(rub.get("task_id") or inferred_task_id)
            scale_cfg = rub.get("scale") or {}
            if isinstance(scale_cfg.get("fatal_violation_cap"), (int, float)):
                inferred_cap = float(scale_cfg["fatal_violation_cap"])
            if scale_cfg.get("reward_scale") in ("unit", "percent"):
                self.reward_scale = str(scale_cfg["reward_scale"])
            for c in rub.get("criteria", []):
                cid = str(c.get("criterion_id") or c.get("id") or "")
                if cid:
                    self.rubric_meta[cid] = c

        inferred_ver = verifier_version
        if rubric_path and Path(rubric_path).is_file():
            manifest_cand = Path(rubric_path).resolve().parent / "verifier_manifest.json"
            if manifest_cand.is_file():
                try:
                    mf = json.loads(manifest_cand.read_text("utf-8"))
                    mf_ver = str(mf.get("verifier_version") or "").strip()
                    if mf_ver and (mf_ver != "1.0.0" or inferred_ver == "1.0.0"):
                        inferred_ver = mf_ver
                except Exception:
                    pass

        env_run_id = (os.environ.get("HARBOR_RUN_ID") or "").strip() or None
        self.task_id = inferred_task_id
        self.verifier_version = inferred_ver
        self.run_id = (str(run_id).strip() if run_id is not None and str(run_id).strip() else None) or env_run_id
        self.fatal_violation_cap = max(0.0, min(1.0, inferred_cap))
        self.items: list[dict[str, Any]] = []
        self.cap_reasons: list[str] = []

    def trigger_score_cap(self, max_normalized_score: float, reason: str) -> None:
        """违反关键业务约束或不可能方案时触发总分封顶（初牛规范 3.2 节）。"""
        self.fatal_violation_cap = min(self.fatal_violation_cap, max(0.0, min(1.0, float(max_normalized_score))))
        if reason:
            self.cap_reasons.append(reason)

    def add_item(
        self,
        criterion_id: str,
        score: float,
        expected: Any,
        observed: Any,
        evidence_path: str = "",
        deduction_reason: str = "",
        weight: float | None = None,
        is_critical_constraint: bool | None = None,
    ) -> dict[str, Any]:
        meta = self.rubric_meta.get(criterion_id, {})
        w = float(weight if weight is not None else meta.get("weight", meta.get("max_score", 10.0)))
        critical = bool(
            is_critical_constraint
            if is_critical_constraint is not None
            else meta.get("is_critical_constraint", meta.get("is_key_gate", False))
        )
        clamped = max(0.0, min(1.0, float(score)))
        earned_points = round(w * clamped, 4)
        if clamped < 0.999999 and not deduction_reason:
            deduction_reason = f"未完全满足判据 {criterion_id}（得分比例 {clamped:.2%}）"
        if critical and clamped < 0.5:
            cap_val = float(meta.get("violation_cap", self.fatal_violation_cap))
            self.trigger_score_cap(cap_val, f"违反关键业务约束 {criterion_id}: {deduction_reason or observed}")

        rec = {
            "criterion_id": criterion_id,
            "title": str(meta.get("title") or meta.get("dimension") or criterion_id),
            "weight": w,
            "score_ratio": round(clamped, 6),
            "earned_points": earned_points,
            "is_critical_constraint": critical,
            "expected": expected,
            "observed": observed,
            "basis": str(meta.get("prompt_basis") or meta.get("condition") or ""),
            "deduction_reason": "" if clamped >= 0.999999 else deduction_reason,
            "evidence_path": evidence_path,
        }
        self.items.append(rec)
        return rec

    def add_subchecks(
        self,
        criterion_id: str,
        subchecks: Sequence[SubCheck],
        evidence_path: str = "",
        weight: float | None = None,
        is_critical_constraint: bool | None = None,
    ) -> dict[str, Any]:
        if not subchecks:
            return self.add_item(
                criterion_id=criterion_id,
                score=0.0,
                expected="non-empty subchecks",
                observed="no subchecks executed",
                evidence_path=evidence_path,
                deduction_reason="未找到可核验的子项结果",
                weight=weight,
                is_critical_constraint=is_critical_constraint,
            )
        total_w = sum(max(0.0, sc.weight) for sc in subchecks)
        passed_w = sum(max(0.0, sc.weight) for sc in subchecks if sc.passed)
        ratio = (passed_w / total_w) if total_w > 0 else 0.0
        failed_reasons = [
            sc.deduction_reason or f"{sc.name} 不符（期望 {sc.expected!r}，实测 {sc.observed!r}）"
            for sc in subchecks
            if not sc.passed
        ]
        exp_summary = {sc.name: sc.expected for sc in subchecks}
        obs_summary = {sc.name: {"ok": sc.passed, "val": sc.observed} for sc in subchecks}
        return self.add_item(
            criterion_id=criterion_id,
            score=ratio,
            expected=exp_summary,
            observed=obs_summary,
            evidence_path=evidence_path,
            deduction_reason="；".join(failed_reasons),
            weight=weight,
            is_critical_constraint=is_critical_constraint,
        )

    def fail_all_missing(self, reason: str = "未检测到约定交付产物（空输出）", evidence_path: str = "output/") -> dict[str, Any]:
        """当待测产物为空（空输出自检）时，全部条目记 0 分并输出合法 0.0 奖励。"""
        self.items.clear()
        self.cap_reasons.clear()
        for cid, meta in self.rubric_meta.items():
            self.add_item(
                criterion_id=cid,
                score=0.0,
                expected=meta.get("condition", "交付物存在且内容有效"),
                observed="missing",
                evidence_path=evidence_path,
                deduction_reason=reason,
                weight=float(meta.get("weight", meta.get("max_score", 10.0))),
                is_critical_constraint=False,
            )
        return self.build_scores_report()

    def build_scores_report(self, error_note: str | None = None) -> dict[str, Any]:
        raw_points = sum(it["earned_points"] for it in self.items if it["weight"] > 0)
        max_points = sum(it["weight"] for it in self.items if it["weight"] > 0)
        uncapped_norm = max(0.0, min(1.0, raw_points / max_points)) if max_points > 0 else 0.0
        capped = bool(self.cap_reasons) and uncapped_norm > self.fatal_violation_cap
        final_norm = min(uncapped_norm, self.fatal_violation_cap) if self.cap_reasons else uncapped_norm
        if error_note:
            final_norm = 0.0
        score_100 = round(final_norm * 100.0, 4)
        reward_value = score_100 if self.reward_scale == "percent" else round(final_norm, 6)
        return {
            "schema_version": "chuniu.scores.v1",
            "task_id": self.task_id,
            "run_id": self.run_id,
            "verifier_version": self.verifier_version,
            "status": "ERROR" if error_note else "GRADED",
            "reward": reward_value,
            "normalized_score": round(final_norm, 6),
            "uncapped_normalized_score": round(uncapped_norm, 6),
            "score_100": score_100,
            "raw_points": round(raw_points, 4),
            "max_points": round(max_points, 4),
            "cap_applied": capped,
            "cap_reasons": list(self.cap_reasons),
            "error": error_note,
            "items": self.items,
        }

    def write_outputs(
        self,
        verifier_log_dir: str | Path | None = None,
        scores_output_path: str | Path | None = None,
        error_note: str | None = None,
    ) -> dict[str, Any]:
        """
        写入 Harbor 标准输出：
        1. verifier_log_dir/reward.txt（单个纯数值，零说明文字）与 reward.json（指标名 -> 纯数值）
        2. scores.json（逐项分数、总分、依据及扣分原因）
        """
        report = self.build_scores_report(error_note=error_note)
        log_dir = Path(verifier_log_dir or os.environ.get("HARBOR_VERIFIER_LOG_DIR", "/logs/verifier"))
        log_dir.mkdir(parents=True, exist_ok=True)

        reward_num = report["reward"]
        reward_str = f"{reward_num:.6f}".rstrip("0").rstrip(".") if isinstance(reward_num, float) else str(reward_num)
        if reward_str in ("", "-0"):
            reward_str = "0"
        (log_dir / "reward.txt").write_text(f"{reward_str}\n", encoding="utf-8")

        reward_metrics: dict[str, float | int] = {
            "reward": float(report["reward"]),
            "normalized_score": float(report["normalized_score"]),
            "score_100": float(report["score_100"]),
            "raw_points": float(report["raw_points"]),
            "max_points": float(report["max_points"]),
        }
        (log_dir / "reward.json").write_text(json.dumps(reward_metrics, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        scores_text = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
        (log_dir / "scores.json").write_text(scores_text, encoding="utf-8")
        if scores_output_path:
            out_p = Path(scores_output_path)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            if out_p.resolve() != (log_dir / "scores.json").resolve():
                out_p.write_text(scores_text, encoding="utf-8")
        return report


# 保持向后兼容别名，方便跨项目复用检查逻辑
GradeReporter = VerifierReporter


def parse_verifier_cli_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Chuniu Harbor Deterministic Verifier")
    parser.add_argument("--artifacts-dir", default="/workspace", help="Directory containing agent deliverables")
    parser.add_argument(
        "--verifier-log-dir",
        default=os.environ.get("HARBOR_VERIFIER_LOG_DIR", "/logs/verifier"),
        help="Directory to write reward.txt, reward.json, and scores.json",
    )
    parser.add_argument("--scores-output", default=None, help="Optional extra path for scores.json")
    parser.add_argument("--input-dir", default=None, help="Optional readonly model_visible_data_room directory")
    parser.add_argument(
        "--run-id",
        default=(os.environ.get("HARBOR_RUN_ID") or "").strip() or None,
        help="Optional run identifier (defaults to HARBOR_RUN_ID env var)",
    )
    return parser.parse_args(argv)


parse_grade_cli_args = parse_verifier_cli_args
