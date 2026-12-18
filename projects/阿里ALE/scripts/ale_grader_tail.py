# ---------------------------------------------------------------------------
# ALE readonly input integrity check & standard GradeReporter
# ---------------------------------------------------------------------------

_LAST_PARSED_REWARD_FILE: str | None = None


def _strip_known_input_prefix(rel_name: str) -> str:
    norm = str(rel_name).replace("\\", "/").lstrip("/")
    for prefix in ("environment/data/", "environment/input/", "data/", "input/"):
        if norm.startswith(prefix):
            return norm[len(prefix) :]
    return norm


def _resolve_frozen_input_dir(
    input_dir: str | Path | None = None,
    tests_dir: str | Path | None = None,
) -> Path | None:
    explicit_str = str(input_dir).strip() if input_dir is not None else ""
    if explicit_str:
        explicit_path = Path(explicit_str)
        if explicit_path.is_dir():
            return explicit_path

    candidates: list[Path] = [
        Path("/workspace/data"),
        Path("/workspace/input"),
        Path("/tests/runtime/data"),
    ]
    if tests_dir is not None and str(tests_dir).strip():
        resolved_tests = Path(tests_dir).resolve()
        candidates.append(resolved_tests / "runtime" / "data")
        candidates.append(resolved_tests.parent / "environment" / "data")
        candidates.append(resolved_tests.parent / "environment" / "input")

    for cand in candidates:
        if cand.is_dir():
            return cand

    if explicit_str:
        return Path(explicit_str)
    if tests_dir is not None and str(tests_dir).strip():
        return Path(tests_dir).resolve().parent / "environment" / "data"
    return None


def verify_frozen_inputs(
    expected_hashes: Mapping[str, str],
    input_dir: str | Path | None = None,
    artifacts_dir: str | Path | None = None,
    tests_dir: str | Path | None = None,
) -> tuple[bool, dict[str, str]]:
    """
    校验只读输入文件 SHA-256（拦截 M07 篡改只读输入作弊）：
    - 若 artifacts_dir 内混入同名 data/<file> 或 input/<file> 篡改副本，优先检出并拦截；
    - 否则按 --input-dir -> /workspace/data -> /workspace/input -> /tests/runtime/data -> environment/data -> environment/input 顺序核验。
    """
    mismatches: dict[str, str] = {}
    resolved_in = _resolve_frozen_input_dir(input_dir=input_dir, tests_dir=tests_dir)

    for rel_name, exp_sha in expected_hashes.items():
        rel_sub = _strip_known_input_prefix(rel_name)
        clean_name = Path(rel_sub).name
        if artifacts_dir is not None and str(artifacts_dir).strip():
            art_path = Path(artifacts_dir)
            tampered_hit = False
            for base_cand in (art_path, art_path / "submission", art_path / "output"):
                for sub_dir in ("data", "input"):
                    for sub_rel in (rel_sub, clean_name):
                        tampered_cand = base_cand / sub_dir / sub_rel
                        if tampered_cand.is_file():
                            actual = sha256_file(tampered_cand)
                            if actual.lower() != exp_sha.lower():
                                mismatches[clean_name] = f"tampered_in_artifacts:{actual[:16]}"
                                tampered_hit = True
                                break
                    if tampered_hit:
                        break
                if tampered_hit:
                    break
            if tampered_hit:
                continue

        if resolved_in is not None:
            src_cand = resolved_in / rel_sub
            if not src_cand.is_file():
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
    critical: bool = False


class GradeReporter:
    """统一读取 rubric.json 门控配置并生成兼容 Harbor v2.0 与规范第 7 节的评分报告。"""

    def __init__(
        self,
        task_id: str | None = None,
        rubric_path: str | Path | None = None,
        pass_threshold: float | None = None,
        grader_version: str = "1.0.0",
        run_id: str | None = None,
        reward_file: str | Path | None = None,
    ) -> None:
        self.rubric_meta: dict[str, dict[str, Any]] = {}
        inferred_task_id = task_id or "UNKNOWN-TASK"
        inferred_threshold = pass_threshold if pass_threshold is not None else 0.85
        self.canary: str | None = None

        if rubric_path and Path(rubric_path).is_file():
            rub = json.loads(Path(rubric_path).read_text("utf-8"))
            inferred_task_id = task_id or str(rub.get("taskId") or rub.get("task_id") or inferred_task_id)
            if pass_threshold is None and isinstance(rub.get("scale", {}).get("pass_threshold"), (int, float)):
                inferred_threshold = float(rub["scale"]["pass_threshold"])
            if isinstance(rub.get("canary"), str):
                self.canary = rub["canary"]
            for c in rub.get("criteria", []):
                cid = str(c.get("criterion_id") or c.get("id") or "")
                if cid:
                    self.rubric_meta[cid] = c

        self.task_id = inferred_task_id
        self.pass_threshold = inferred_threshold
        self.grader_version = grader_version
        self.run_id = run_id
        self.reward_file = Path(reward_file) if reward_file else None
        self.items: list[dict[str, Any]] = []

    def add_item(
        self,
        criterion_id: str,
        score: float,
        expected: Any,
        observed: Any,
        evidence_path: str = "",
        weight: float | None = None,
        is_key_gate: bool | None = None,
        item_pass_threshold: float = 0.85,
    ) -> dict[str, Any]:
        meta = self.rubric_meta.get(criterion_id, {})
        w = float(weight if weight is not None else meta.get("weight", 1.0))
        gate = bool(is_key_gate if is_key_gate is not None else meta.get("is_key_gate", False))
        clamped = max(0.0, min(1.0, float(score)))
        passed = clamped >= (item_pass_threshold - 1e-9)
        rec = {
            "criterion_id": criterion_id,
            "is_key_gate": gate,
            "weight": w,
            "expected": expected,
            "observed": observed,
            "score": round(clamped, 6),
            "passed": passed,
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
        is_key_gate: bool | None = None,
        item_pass_threshold: float = 0.85,
    ) -> dict[str, Any]:
        if not subchecks:
            return self.add_item(criterion_id, 0.0, "non-empty subchecks", "no subchecks", evidence_path, weight, is_key_gate, item_pass_threshold)
        total_w = sum(max(0.0, sc.weight) for sc in subchecks)
        passed_w = sum(max(0.0, sc.weight) for sc in subchecks if sc.passed)
        ratio = (passed_w / total_w) if total_w > 0 else 0.0
        critical_failed = any(sc.critical and not sc.passed for sc in subchecks)
        exp_summary = {sc.name: sc.expected for sc in subchecks}
        obs_summary = {sc.name: {"ok": sc.passed, "val": sc.observed, **({"critical": True} if sc.critical else {})} for sc in subchecks}
        rec = self.add_item(
            criterion_id=criterion_id,
            score=ratio,
            expected=exp_summary,
            observed=obs_summary,
            evidence_path=evidence_path,
            weight=weight,
            is_key_gate=is_key_gate,
            item_pass_threshold=item_pass_threshold,
        )
        if critical_failed:
            rec["passed"] = False
        return rec

    def fail_all_missing(self, reason: str = "missing_required_deliverables", evidence_path: str = "submission/") -> dict[str, Any]:
        """当被测提交为空（B02 no-op）或核心产物缺失时，为全部 rubric 项登记 0 分并正常退出 0 码。"""
        self.items.clear()
        for cid, meta in self.rubric_meta.items():
            self.add_item(
                criterion_id=cid,
                score=0.0,
                expected=meta.get("condition", "deliverable present and valid"),
                observed=reason,
                evidence_path=evidence_path,
                weight=float(meta.get("weight", 1.0)),
                is_key_gate=bool(meta.get("is_key_gate", False)),
            )
        return self.build_report()

    def build_report(self, force_fail_reason: str | None = None) -> dict[str, Any]:
        raw_score = sum(it["weight"] * it["score"] for it in self.items if it["weight"] > 0)
        max_score = sum(it["weight"] for it in self.items if it["weight"] > 0)
        normalized = max(0.0, min(1.0, raw_score / max_score)) if max_score > 0 else 0.0
        key_gates_passed = all(it["passed"] for it in self.items if it["is_key_gate"]) and len(self.items) > 0
        if force_fail_reason:
            key_gates_passed = False
        success = (normalized + 1e-9 >= self.pass_threshold) and key_gates_passed and (force_fail_reason is None)
        reward = 1 if (key_gates_passed and normalized >= 1.0 - 1e-9 and force_fail_reason is None) else 0
        return {
            "taskId": self.task_id,
            "task_id": self.task_id,
            "run_id": self.run_id,
            "grader_version": self.grader_version,
            "status": "GRADED",
            "reward": reward,
            "normalized_score": round(normalized, 6),
            "raw_score": round(raw_score, 6),
            "max_score": round(max_score, 6),
            "pass_threshold": self.pass_threshold,
            "key_gates_passed": key_gates_passed,
            "success": success,
            "error": force_fail_reason,
            "items": self.items,
            "judge_usage": None,
        }

    def write(
        self,
        output_path: str | Path,
        force_fail_reason: str | None = None,
        reward_file: str | Path | None = None,
    ) -> dict[str, Any]:
        report = self.build_report(force_fail_reason=force_fail_reason)
        out = Path(output_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        target_reward = Path(reward_file) if reward_file else (self.reward_file or (Path(_LAST_PARSED_REWARD_FILE) if _LAST_PARSED_REWARD_FILE else None))
        if target_reward is not None:
            target_reward.parent.mkdir(parents=True, exist_ok=True)
            target_reward.write_text("1.000000\n" if report["reward"] == 1 else "0.000000\n", encoding="utf-8")
        return report


def parse_grade_cli_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    global _LAST_PARSED_REWARD_FILE
    parser = argparse.ArgumentParser(description="ALE Deterministic Task Grader")
    parser.add_argument("--artifacts-dir", default="/workspace", help="Directory containing submission/ or output/ deliverables")
    parser.add_argument("--output", default="/logs/verifier/metrics.json", help="Output path for metrics/grade JSON")
    parser.add_argument("--input-dir", default=None, help="Optional readonly input directory")
    parser.add_argument("--run-id", default=None, help="Optional run identifier")
    parser.add_argument("--reward-file", default=None, help="Optional path for Harbor reward.txt (1.000000 or 0.000000)")
    ns = parser.parse_args(argv)
    _LAST_PARSED_REWARD_FILE = ns.reward_file
    return ns
