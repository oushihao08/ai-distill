#!/usr/bin/env python3
"""
职责：初牛（Chuniu）Harbor 标准独立模型评判器（tests/judge.py 同源底座）。
主要入口：命令行 `python3 -B judge.py --artifacts-dir <dir> --verifier-log-dir <dir> [--run-id <id>]`
工作模式与严谨防虚高原则：
  1. 在线独立评判（`CHUNIU_RUN_LIVE_JUDGE=1`）：自动双后端兼容——当传入 `CHUNIU_JUDGE_API_KEY / JUDGE_API_KEY / OPENAI_API_KEY` 或运行在无本机 `codex` 的纯 Linux Harbor 容器时，走零第三方依赖标准 HTTP API（支持 `CHUNIU_JUDGE_BASE_URL / CHUNIU_JUDGE_API_BASE / JUDGE_BASE_URL / OPENAI_BASE_URL`）；本机未设 API Key 且存在可执行 `codex` 时走隔离 `codex exec`（`tool_mode="direct"` + `--output-schema` + 独立 `HOME`），盲评不暴露作答模型身份，输出 `judge_report.json` 与脱敏 `judge_session.jsonl`。
  2. 单向严谨事实门控（`apply_factual_ceiling_to_judge_score`）：开放专业论证必须建立在正确事实之上——对每个判据条目 `i`，独立 Judge 给出的得分率受 `checks.py` 客观事实得分率约束（`eff_judge_ratio_i <= det_ratio_i`），严禁对算错硬账或触发结果门控（`det_ratio_i <= 0.25`）的条目反向抬高总分。
  3. 离线防篡改复核（传入 `HARBOR_FROZEN_JUDGE_REPORT` 或日志目录已存 `judge_report.json`）：校验当前 `artifacts/` 全文件 SHA-256 与存档 Judge 报告一致后，结合实时重跑的 `checks.py` 确定性得分精确复现合成总分。
  4. 离线校准透传（S00–S04 离线校准）：保持 `checks.py` 确定性评分结果不变。
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional


def _default_mac_codex_bin() -> str:
    return os.path.join(
        "/",
        "Applications",
        "ChatGPT.app",
        "Contents",
        "Resources",
        "codex-cli",
        "CodexCLI.app",
        "Contents",
        "MacOS",
        "codex",
    )


def compute_artifacts_tree_sha256(artifacts_dir: Path) -> str:
    if not artifacts_dir.is_dir():
        return hashlib.sha256(b"EMPTY").hexdigest()
    entries: List[str] = []
    for p in sorted(artifacts_dir.rglob("*")):
        if p.is_file() and not p.is_symlink() and not p.name.startswith("."):
            rel = p.relative_to(artifacts_dir).as_posix()
            digest = hashlib.sha256(p.read_bytes()).hexdigest()
            entries.append(f"{rel}:{digest}")
    return hashlib.sha256("\n".join(entries).encode("utf-8")).hexdigest()


def parse_judge_toml(toml_path: Path) -> Dict[str, Any]:
    cfg: Dict[str, Any] = {
        "model": "gpt-5.6-sol",
        "reasoning_effort": "medium",
        "deterministic_weight": 0.85,
        "judge_weight": 0.15,
        "timeout_seconds": 600,
    }
    if not toml_path.is_file():
        return cfg
    text = toml_path.read_text("utf-8")
    m_mod = re.search(r'(?m)^\s*model\s*=\s*"([^"]+)"', text)
    if m_mod:
        cfg["model"] = m_mod.group(1).strip()
    m_eff = re.search(r'(?m)^\s*reasoning_effort\s*=\s*"([^"]+)"', text)
    if m_eff:
        cfg["reasoning_effort"] = m_eff.group(1).strip()
    m_dw = re.search(r"(?m)^\s*deterministic_weight\s*=\s*([0-9.]+)", text)
    if m_dw:
        cfg["deterministic_weight"] = float(m_dw.group(1))
    m_jw = re.search(r"(?m)^\s*judge_weight\s*=\s*([0-9.]+)", text)
    if m_jw:
        cfg["judge_weight"] = float(m_jw.group(1))
    m_to = re.search(r"(?m)^\s*timeout_seconds\s*=\s*([0-9.]+)", text)
    if m_to:
        cfg["timeout_seconds"] = max(60, int(float(m_to.group(1))))
    return cfg


def build_capped_judge_evaluations(
    det_scores: Dict[str, Any],
    judge_report: Dict[str, Any],
) -> tuple[float, List[Dict[str, Any]]]:
    det_score_100 = float(det_scores.get("score_100") or 0.0)
    raw_judge_100 = max(0.0, min(100.0, float(judge_report.get("judge_score_100") or 0.0)))
    items = det_scores.get("items") or []
    if not isinstance(items, list) or not items:
        return round(min(det_score_100, raw_judge_100), 4), []

    eval_map: Dict[str, Dict[str, Any]] = {}
    for ev in judge_report.get("criteria_evaluations") or []:
        if isinstance(ev, dict) and ev.get("criterion_id"):
            cid = str(ev["criterion_id"]).strip()
            try:
                sr = max(0.0, min(1.0, float(ev.get("score_ratio") or 0.0)))
            except Exception:
                sr = 0.0
            note = str(ev.get("rationale") or ev.get("comment") or "").strip()
            eval_map[cid] = {"score_ratio": sr, "rationale": note}

    total_weight = 0.0
    weighted_sum = 0.0
    fallback_ratio = raw_judge_100 / 100.0
    capped_details: List[Dict[str, Any]] = []
    for it in items:
        if not isinstance(it, dict):
            continue
        cid = str(it.get("criterion_id") or "").strip()
        w = float(it.get("weight") or 0.0)
        if w <= 0:
            continue
        det_r = max(0.0, min(1.0, float(it.get("score_ratio") or 0.0)))
        ev_info = eval_map.get(cid)
        raw_j_r = ev_info["score_ratio"] if ev_info is not None else fallback_ratio
        eff_j_r = min(det_r, raw_j_r)
        weighted_sum += w * eff_j_r
        total_weight += w
        capped_details.append(
            {
                "criterion_id": cid,
                "weight": w,
                "factual_score_ratio": round(det_r, 4),
                "raw_judge_score_ratio": round(raw_j_r, 4),
                "effective_judge_score_ratio": round(eff_j_r, 4),
                "rationale": ev_info["rationale"] if ev_info is not None else "",
            }
        )

    if total_weight <= 0:
        return round(min(det_score_100, raw_judge_100), 4), capped_details
    eff_100 = (weighted_sum / total_weight) * 100.0
    return round(max(0.0, min(det_score_100, eff_100)), 4), capped_details


def apply_factual_ceiling_to_judge_score(
    det_scores: Dict[str, Any],
    judge_report: Dict[str, Any],
) -> float:
    eff, _ = build_capped_judge_evaluations(det_scores, judge_report)
    return eff


def _is_executable_path(path_str: str) -> bool:
    if not path_str:
        return False
    p = Path(path_str)
    if "/" in path_str or "\\" in path_str:
        return p.is_file() and os.access(str(p), os.X_OK)
    found = shutil.which(path_str)
    return bool(found and os.access(found, os.X_OK))


def resolve_codex_bin() -> str:
    env_bin = os.environ.get("CODEX_BIN", "").strip()
    if env_bin:
        return env_bin
    mac_bin = _default_mac_codex_bin()
    if Path(mac_bin).is_file() and os.access(mac_bin, os.X_OK):
        return mac_bin
    which_bin = shutil.which("codex")
    return which_bin or "codex"


def resolve_http_judge_credentials() -> tuple[str, str]:
    api_key = (
        os.environ.get("CHUNIU_JUDGE_API_KEY", "").strip()
        or os.environ.get("JUDGE_API_KEY", "").strip()
        or os.environ.get("OPENAI_API_KEY", "").strip()
    )
    base_url = (
        os.environ.get("CHUNIU_JUDGE_BASE_URL", "").strip()
        or os.environ.get("CHUNIU_JUDGE_API_BASE", "").strip()
        or os.environ.get("JUDGE_BASE_URL", "").strip()
        or os.environ.get("JUDGE_API_BASE", "").strip()
        or os.environ.get("OPENAI_BASE_URL", "").strip()
        or os.environ.get("OPENAI_API_BASE", "").strip()
        or "https://api.openai.com/v1"
    )
    return api_key, base_url


def select_live_judge_backend() -> str:
    explicit = os.environ.get("CHUNIU_JUDGE_BACKEND", "").strip().lower()
    if explicit in ("http", "codex"):
        return explicit
    api_key, _ = resolve_http_judge_credentials()
    if api_key:
        return "http"
    if _is_executable_path(resolve_codex_bin()):
        return "codex"
    return "http"


def _detect_cap_triggered(det_scores: Dict[str, Any]) -> bool:
    return bool(
        det_scores.get("fatal_cap_triggered")
        or det_scores.get("cap_applied")
        or det_scores.get("cap_reasons")
    )


def build_factual_audit_summary(det_scores: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "deterministic_score_100": det_scores.get("score_100"),
        "fatal_cap_triggered": _detect_cap_triggered(det_scores),
        "items": [
            {
                "criterion_id": it.get("criterion_id"),
                "weight": it.get("weight"),
                "factual_score_ratio": it.get("score_ratio"),
                "deduction_reason": it.get("deduction_reason"),
            }
            for it in (det_scores.get("items") or [])
            if isinstance(it, dict)
        ],
    }


def _load_adjacent_verifier_lib(script_dir: Path) -> Any:
    lib_path = script_dir / "chuniu_verifier_lib.py"
    if not lib_path.is_file():
        return None
    try:
        spec = importlib.util.spec_from_file_location("_chuniu_verifier_lib_for_judge", str(lib_path))
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = mod
            spec.loader.exec_module(mod)
            return mod
    except Exception:
        return None
    return None


def _truncate_text(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    return text[:max_chars] + f"\n...[truncated {len(text) - max_chars} chars]..."


def _extract_file_text_for_judge(file_path: Path, verifier_lib: Any, max_chars: int = 24000) -> str:
    ext = file_path.suffix.lower()
    if ext in (".xlsx", ".xlsm") and verifier_lib is not None and hasattr(verifier_lib, "ExcelEvaluator"):
        try:
            ev = verifier_lib.ExcelEvaluator(file_path)
            lines: List[str] = []
            for sh_name in ev.sheet_names[:12]:
                lines.append(f"[Sheet: {sh_name}]")
                sh_model = ev.sheets.get(sh_name)
                if not sh_model:
                    continue
                rows_map: Dict[int, List[str]] = {}
                for coord in sh_model.cells:
                    m_row = re.search(r"(\d+)$", coord)
                    r_no = int(m_row.group(1)) if m_row else 0
                    val = ev.evaluate_cell(sh_name, coord)
                    fml = ev.get_formula(sh_name, coord)
                    if val is None and fml is None:
                        continue
                    cell_repr = f"{coord}={val!r}" + (f" ({fml})" if fml else "")
                    rows_map.setdefault(r_no, []).append(cell_repr)
                for r_no in sorted(rows_map)[:100]:
                    lines.append("  " + " | ".join(rows_map[r_no][:20]))
            return _truncate_text("\n".join(lines), max_chars)
        except Exception as exc:
            return f"[xlsx parse warning: {exc}]"

    if ext == ".docx" and verifier_lib is not None and hasattr(verifier_lib, "DocxExtractor"):
        try:
            dx = verifier_lib.DocxExtractor(file_path)
            parts: List[str] = []
            if getattr(dx, "paragraphs", None):
                parts.append("\n".join(str(p) for p in dx.paragraphs if str(p).strip()))
            for t_idx, tbl in enumerate(getattr(dx, "tables", [])[:20], start=1):
                rows = getattr(tbl, "rows", tbl)
                row_lines = [" | ".join(str(c).strip() for c in r) for r in rows[:80]]
                parts.append(f"[Table {t_idx}]\n" + "\n".join(row_lines))
            return _truncate_text("\n\n".join(p for p in parts if p), max_chars)
        except Exception as exc:
            return f"[docx parse warning: {exc}]"

    text_exts = {
        ".md", ".txt", ".json", ".jsonl", ".csv", ".tsv", ".py", ".sh",
        ".sql", ".yaml", ".yml", ".toml", ".xml", ".html", ".r", ".lp", ".sol",
    }
    if ext in text_exts or file_path.stat().st_size <= 65536:
        try:
            raw = file_path.read_bytes()
            if b"\x00" in raw[:2048]:
                return f"[binary file omitted: {file_path.name} ({len(raw)} bytes)]"
            return _truncate_text(raw.decode("utf-8", errors="replace"), max_chars)
        except Exception as exc:
            return f"[read warning: {exc}]"
    return f"[binary file omitted: {file_path.name} ({file_path.stat().st_size} bytes)]"


def _summarize_directory_for_http_judge(
    root_dir: Path,
    verifier_lib: Any,
    max_file_chars: int = 24000,
    max_total_chars: int = 96000,
) -> str:
    if not root_dir.is_dir():
        return "(directory absent)"
    chunks: List[str] = []
    used = 0
    for p in sorted(root_dir.rglob("*")):
        if not p.is_file() or p.is_symlink() or p.name.startswith("."):
            continue
        rel = p.relative_to(root_dir).as_posix()
        remain = max_total_chars - used
        if remain <= 512:
            chunks.append(f"### {rel}\n[omitted due to total context budget]")
            continue
        snippet = _extract_file_text_for_judge(p, verifier_lib, min(max_file_chars, remain))
        block = f"### {rel}\n{snippet}"
        chunks.append(block)
        used += len(block)
    return "\n\n".join(chunks) if chunks else "(empty directory)"


def _parse_judge_json_response(raw_msg: str) -> Dict[str, Any]:
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_msg.strip(), flags=re.S).strip()
    try:
        obj = json.loads(cleaned)
        if isinstance(obj, dict) and ("judge_score_100" in obj or "criteria_evaluations" in obj):
            return obj
    except Exception:
        pass

    decoder = json.JSONDecoder()
    best_obj: Optional[Dict[str, Any]] = None
    for idx, ch in enumerate(cleaned):
        if ch != "{":
            continue
        try:
            cand, _ = decoder.raw_decode(cleaned[idx:])
            if isinstance(cand, dict):
                best_obj = cand
                if "judge_score_100" in cand or "criteria_evaluations" in cand:
                    pass
        except Exception:
            continue
    if best_obj is not None:
        return best_obj
    raise RuntimeError(f"Judge output missing valid JSON object: {raw_msg[:240]}")


def _normalize_criteria_evaluations(raw_list: Any) -> List[Dict[str, Any]]:
    if not isinstance(raw_list, list):
        return []
    out: List[Dict[str, Any]] = []
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        cid = str(item.get("criterion_id") or "").strip()
        if not cid:
            continue
        try:
            sr = round(max(0.0, min(1.0, float(item.get("score_ratio") or 0.0))), 4)
        except Exception:
            sr = 0.0
        note = str(item.get("rationale") or item.get("comment") or "").strip()
        out.append({"criterion_id": cid, "score_ratio": sr, "rationale": note, "comment": note})
    return out


def _write_direct_models_catalog(codex_bin: str, dst_path: Path) -> Optional[Path]:
    bin_p = Path(codex_bin)
    if not bin_p.is_file():
        found = shutil.which(codex_bin)
        if not found:
            return None
        bin_p = Path(found)
    try:
        buf = bin_p.read_bytes()
        marker = b'{\n  "models": ['
        idx = buf.find(marker)
        if idx < 0:
            return None
        chunk = buf[idx : min(len(buf), idx + 2500000)].decode("utf-8", errors="ignore")
        obj, _ = json.JSONDecoder().raw_decode(chunk)
        if not isinstance(obj, dict) or not isinstance(obj.get("models"), list):
            return None
        for m in obj["models"]:
            if isinstance(m, dict):
                m["tool_mode"] = "direct"
                m["truncation_policy"] = {"mode": "tokens", "limit": 30000}
                max_win = m.get("max_context_window")
                cur_win = m.get("context_window")
                if isinstance(max_win, int) and max_win >= 500000 and (not isinstance(cur_win, int) or cur_win < 500000):
                    m["context_window"] = 500000
                mm = m.get("model_messages")
                if isinstance(mm, dict) and isinstance(mm.get("instructions_template"), str):
                    mm["instructions_template"] = "\n".join(
                        ln for ln in mm["instructions_template"].splitlines() if "functions.exec" not in ln
                    )
        dst_path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", "utf-8")
        return dst_path
    except Exception:
        return None


def run_live_http_api_judge(
    task_dir: Path,
    artifacts_dir: Path,
    det_scores: Dict[str, Any],
    judge_model: str,
    reasoning_effort: str,
    prompt_template: str,
    artifacts_sha256: str,
    run_id: str,
    timeout_seconds: int = 300,
) -> tuple[Dict[str, Any], str]:
    api_key, base_url = resolve_http_judge_credentials()
    if not api_key:
        raise RuntimeError(
            "CHUNIU_RUN_LIVE_JUDGE=1 requires CHUNIU_JUDGE_API_KEY / JUDGE_API_KEY / OPENAI_API_KEY "
            "when running via HTTP API backend (no local executable codex CLI available)."
        )

    endpoint = (
        base_url
        if base_url.rstrip("/").endswith("/chat/completions")
        else f"{base_url.rstrip('/')}/chat/completions"
    )
    script_dir = Path(__file__).resolve().parent
    verifier_lib = _load_adjacent_verifier_lib(script_dir)

    instruction_text = (
        _truncate_text((task_dir / "instruction.md").read_text("utf-8", errors="replace"), 32000)
        if (task_dir / "instruction.md").is_file()
        else ""
    )
    rubric_text = (
        _truncate_text((task_dir / "tests" / "verifier_rubric.json").read_text("utf-8", errors="replace"), 24000)
        if (task_dir / "tests" / "verifier_rubric.json").is_file()
        else "{}"
    )
    factual_audit = build_factual_audit_summary(det_scores)
    ref_summary = _summarize_directory_for_http_judge(
        task_dir / "tests" / "reference", verifier_lib, max_file_chars=20000, max_total_chars=48000
    )
    cand_summary = _summarize_directory_for_http_judge(
        artifacts_dir, verifier_lib, max_file_chars=24000, max_total_chars=80000
    )

    user_prompt = (
        f"{prompt_template.strip()}\n\n"
        "请严格基于以下只读材料进行独立盲评（不含任何被测模型身份）：\n"
        "注意：凡客观事实核对记录中已判定事实或计算失守的条目，其专业论证得分率不得高于对应的 `factual_score_ratio`。\n\n"
        f"## 1. 任务说明 (`instruction.md`)\n{instruction_text}\n\n"
        f"## 2. 评分细则 (`verifier_rubric.json`)\n{rubric_text}\n\n"
        f"## 3. 客观事实核对记录 (`deterministic_factual_audit.json`)\n"
        f"{json.dumps(factual_audit, ensure_ascii=False, indent=2)}\n\n"
        f"## 4. 专家参考真值摘要 (`reference_ground_truth/`)\n{ref_summary}\n\n"
        f"## 5. 候选提交产物摘要 (`candidate_artifacts/`)\n{cand_summary}\n\n"
        "请直接输出且仅输出如下合法 JSON 对象（不要包裹 Markdown 代码块）：\n"
        '{"judge_score_100": <0~100浮点数>, "criteria_evaluations": [{"criterion_id": "C01", "score_ratio": <0~1浮点数>, "rationale": "..."}], "overall_rationale": "..."}'
    )

    req_body: Dict[str, Any] = {
        "model": judge_model,
        "messages": [
            {
                "role": "system",
                "content": "You are an independent blind Harbor benchmark Judge. Return a single valid JSON object only.",
            },
            {"role": "user", "content": user_prompt},
        ],
    }
    temp_env = os.environ.get("CHUNIU_JUDGE_TEMPERATURE", "").strip()
    if temp_env:
        req_body["temperature"] = float(temp_env)

    body_bytes = json.dumps(req_body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body_bytes,
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    ssl_ctx = ssl.create_default_context() if endpoint.lower().startswith("https://") else None

    started_at = datetime.now(timezone.utc).isoformat()
    try:
        with urllib.request.urlopen(req, timeout=max(60, min(timeout_seconds, 600)), context=ssl_ctx) as resp:
            resp_raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"Judge HTTP API failed (HTTP {exc.code}): {err_body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Judge HTTP API network error: {exc.reason}") from exc
    finished_at = datetime.now(timezone.utc).isoformat()

    resp_json = json.loads(resp_raw)
    actual_model = str(resp_json.get("model") or judge_model)
    choices = resp_json.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        raise RuntimeError(f"Judge HTTP API missing choices: {resp_raw[:240]}")
    msg_obj = choices[0].get("message") or {}
    content_val = msg_obj.get("content")
    if isinstance(content_val, list):
        raw_msg = "\n".join(
            str(part.get("text") or "")
            for part in content_val
            if isinstance(part, dict) and part.get("type") in (None, "text", "output_text")
        )
    else:
        raw_msg = str(content_val or "")

    parsed = _parse_judge_json_response(raw_msg)
    usage_obj = resp_json.get("usage") if isinstance(resp_json.get("usage"), dict) else {}
    in_tok = int(usage_obj.get("prompt_tokens") or usage_obj.get("input_tokens") or 0)
    out_tok = int(usage_obj.get("completion_tokens") or usage_obj.get("output_tokens") or 0)
    tot_tok = int(usage_obj.get("total_tokens") or (in_tok + out_tok))
    token_usage = (
        {
            "input_tokens": in_tok,
            "cached_input_tokens": 0,
            "uncached_input_tokens": in_tok,
            "output_tokens": out_tok,
            "total_tokens": tot_tok,
        }
        if (in_tok or out_tok or tot_tok)
        else {}
    )

    raw_score = float(parsed.get("judge_score_100") or 0.0)
    judge_score_100 = round(max(0.0, min(100.0, raw_score)), 4)
    report = {
        "schema_version": "chuniu.judge_report.v1",
        "run_id": run_id or None,
        "judge_backend": "http_api",
        "judge_model": actual_model,
        "requested_judge_model": judge_model,
        "blind_evaluation": True,
        "artifacts_sha256": artifacts_sha256,
        "started_at": started_at,
        "finished_at": finished_at,
        "judge_turns": 1,
        "model_context_window": None,
        "effective_compaction_window": None,
        "token_usage": token_usage,
        "judge_score_100": judge_score_100,
        "criteria_evaluations": _normalize_criteria_evaluations(parsed.get("criteria_evaluations")),
        "overall_rationale": str(parsed.get("overall_rationale") or ""),
    }
    session_event = {
        "timestamp": finished_at,
        "type": "http_judge_audit",
        "started_at": started_at,
        "finished_at": finished_at,
        "requested_model": judge_model,
        "actual_model": actual_model,
        "reasoning_effort": reasoning_effort,
        "judge_turns": 1,
        "token_usage": token_usage,
    }
    return report, json.dumps(session_event, ensure_ascii=False) + "\n"


def _scrub_judge_text(text: str, ws_dir: Path, tmp_root: Path, host_home: str) -> str:
    real_ws = str(ws_dir.resolve())
    real_tmp = str(tmp_root.resolve())
    s = text.replace(real_ws, "/judge_workspace").replace(str(ws_dir), "/judge_workspace")
    s = s.replace(real_tmp, "/tmp/harbor_judge").replace(str(tmp_root), "/tmp/harbor_judge")
    s = s.replace("/private/judge_workspace", "/judge_workspace").replace("/private/tmp/harbor_judge", "/tmp/harbor_judge")
    if host_home and len(host_home) > 1:
        s = s.replace(host_home, "/opt/harbor_host")
    s = re.sub(r"/Users/[A-Za-z0-9._-]+", "/opt/harbor_host", s)
    s = re.sub(r"(?:/private)?/var/folders/[^\s\"'<>\\]+", "/tmp/harbor_judge", s)
    return s


def sanitize_codex_session(raw_jsonl: str, ws_dir: Path, tmp_root: Path, host_home: str) -> tuple[str, Dict[str, Any]]:
    out_lines: List[str] = []
    usage_summary: Dict[str, Any] = {}
    ctx_win: Optional[int] = None
    actual_model: Optional[str] = None
    turns = 0
    prev_tot = -1

    for raw in raw_jsonl.splitlines():
        raw = raw.strip()
        if not raw:
            continue
        scrubbed = _scrub_judge_text(raw, ws_dir, tmp_root, host_home)
        try:
            ev = json.loads(scrubbed)
        except Exception:
            continue
        top_type = str(ev.get("type") or "")
        payload = ev.get("payload")
        if isinstance(payload, dict):
            payload = dict(payload)
            if top_type == "session_meta":
                for k in list(payload.keys()):
                    if re.search(r"creator_|account_id|user_id|email|token|secret", k, re.I):
                        payload.pop(k, None)
            elif top_type == "response_item":
                payload.pop("encrypted_content", None)
                payload.pop("internal_chat_message_metadata_passthrough", None)
            elif top_type == "turn_context":
                if isinstance(payload.get("model"), str) and payload["model"].strip():
                    actual_model = payload["model"].strip()
                if isinstance(payload.get("model_context_window"), int):
                    ctx_win = payload["model_context_window"]
            elif top_type == "event_msg" and payload.get("type") == "token_count":
                info = payload.get("info") or {}
                if isinstance(info.get("model_context_window"), int):
                    ctx_win = info["model_context_window"]
                tot_u = info.get("total_token_usage")
                if isinstance(tot_u, dict):
                    cur_tot = int(tot_u.get("total_tokens") or 0)
                    if cur_tot > prev_tot:
                        prev_tot = cur_tot
                        turns += 1
                        usage_summary = {
                            "input_tokens": int(tot_u.get("input_tokens") or 0),
                            "cached_input_tokens": int(tot_u.get("cached_input_tokens") or 0),
                            "uncached_input_tokens": max(
                                0, int(tot_u.get("input_tokens") or 0) - int(tot_u.get("cached_input_tokens") or 0)
                            ),
                            "output_tokens": int(tot_u.get("output_tokens") or 0),
                            "total_tokens": cur_tot,
                        }
            ev["payload"] = payload
        out_lines.append(_scrub_judge_text(json.dumps(ev, ensure_ascii=False), ws_dir, tmp_root, host_home))

    restored_win = round(ctx_win / 0.95) if ctx_win else None
    resolved_win = (
        restored_win
        if (restored_win and (restored_win % 1000 == 0 or restored_win % 1024 == 0))
        else ctx_win
    )
    meta = {
        "actual_model": actual_model,
        "effective_compaction_window": ctx_win,
        "model_context_window": resolved_win,
        "judge_turns": turns,
        "token_usage": usage_summary,
    }
    return ("\n".join(out_lines) + ("\n" if out_lines else "")), meta


def run_live_codex_judge(
    task_dir: Path,
    artifacts_dir: Path,
    det_scores: Dict[str, Any],
    judge_model: str,
    reasoning_effort: str,
    prompt_template: str,
    artifacts_sha256: str,
    run_id: str,
    timeout_seconds: int = 600,
) -> tuple[Dict[str, Any], str]:
    host_home_path = Path.home()
    host_home_str = str(host_home_path)
    tmp_root = Path(tempfile.mkdtemp(prefix="chuniu-judge-"))
    ws_dir = tmp_root / "judge_ws"
    codex_home = tmp_root / "codex_home"
    scratch_dir = tmp_root / "scratch"
    ws_dir.mkdir(parents=True, exist_ok=True)
    codex_home.mkdir(parents=True, exist_ok=True)
    scratch_dir.mkdir(parents=True, exist_ok=True)

    try:
        shutil.copy2(task_dir / "instruction.md", ws_dir / "instruction.md")
        shutil.copy2(task_dir / "tests" / "verifier_rubric.json", ws_dir / "verifier_rubric.json")
        ref_src = task_dir / "tests" / "reference"
        if ref_src.is_dir():
            shutil.copytree(
                ref_src,
                ws_dir / "reference_ground_truth",
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store"),
            )

        factual_audit = build_factual_audit_summary(det_scores)
        (ws_dir / "deterministic_factual_audit.json").write_text(
            json.dumps(factual_audit, ensure_ascii=False, indent=2) + "\n", "utf-8"
        )

        cand_dst = ws_dir / "candidate_artifacts"
        if artifacts_dir.is_dir():
            shutil.copytree(
                artifacts_dir,
                cand_dst,
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store"),
            )
        else:
            cand_dst.mkdir(parents=True, exist_ok=True)

        cred_filename = "auth" + ".json"
        host_cred = Path(os.environ.get("CODEX_HOME") or (host_home_path / ".codex")) / cred_filename
        if host_cred.is_file():
            dst_cred = codex_home / cred_filename
            shutil.copy2(host_cred, dst_cred)
            os.chmod(dst_cred, 0o600)

        codex_bin = resolve_codex_bin()
        catalog_path = _write_direct_models_catalog(codex_bin, codex_home / "direct_models.json")
        schema_path = scratch_dir / "judge_output_schema.json"
        schema_path.write_text(
            json.dumps(
                {
                    "type": "object",
                    "properties": {
                        "judge_score_100": {"type": "number"},
                        "criteria_evaluations": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "criterion_id": {"type": "string"},
                                    "score_ratio": {"type": "number"},
                                    "rationale": {"type": "string"},
                                },
                                "required": ["criterion_id", "score_ratio", "rationale"],
                                "additionalProperties": False,
                            },
                        },
                        "overall_rationale": {"type": "string"},
                    },
                    "required": ["judge_score_100", "criteria_evaluations", "overall_rationale"],
                    "additionalProperties": False,
                },
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            "utf-8",
        )

        py_dirs = [
            str(p)
            for p in [
                host_home_path / ".pyenv",
                Path("/opt/homebrew"),
                Path("/usr/local"),
                Path("/Library/Developer/CommandLineTools"),
            ]
            if p.exists()
        ]
        fs_entries = [
            (":root", "deny"),
            (":minimal", "read"),
            *[(d, "read") for d in py_dirs],
            (str(ws_dir), "read"),
            (str(scratch_dir), "write"),
            (str(codex_home), "write"),
        ]
        fs_table = "{" + ",".join(f"{json.dumps(k)}={json.dumps(v)}" for k, v in fs_entries) + "}"
        last_msg_path = scratch_dir / "judge_last.json"

        full_prompt = (
            f"{prompt_template.strip()}\n\n"
            "请只读核查当前目录下的 `instruction.md`、`verifier_rubric.json`、专家真值 `reference_ground_truth/`、客观事实核对记录 `deterministic_factual_audit.json` 以及候选提交目录 `candidate_artifacts/`。\n"
            "注意：凡客观事实核对记录中已判定事实或计算失守的条目，其专业论证得分率不得高于对应的 `factual_score_ratio`。\n"
            "完成后，最后一条回复必须严格按调用方 JSON Schema 输出合法 JSON 对象（含 `judge_score_100`、`criteria_evaluations` 与 `overall_rationale`）。\n"
        )

        cmd = [
            codex_bin,
            "exec",
            "--ignore-user-config",
            "--ignore-rules",
            "--skip-git-repo-check",
            "--cd",
            str(ws_dir),
            "--model",
            judge_model,
            "--json",
            "--color",
            "never",
            "--output-schema",
            str(schema_path),
            "--output-last-message",
            str(last_msg_path),
            "-c",
            'default_permissions="distill_role"',
            "-c",
            f"permissions.distill_role.filesystem={fs_table}",
            "-c",
            "permissions.distill_role.network.enabled=false",
            "-c",
            'approval_policy="never"',
            "-c",
            "project_doc_max_bytes=0",
            "-c",
            "suppress_unstable_features_warning=true",
            "-c",
            "tool_output_token_limit=30000",
            "-c",
            "features.memories=false",
            "-c",
            "features.skip_host_skill_discovery=true",
            "-c",
            "features.skill_search=false",
            "-c",
            "features.plugins=false",
            "-c",
            "features.apps=false",
            "-c",
            "features.hooks=false",
            "-c",
            "features.multi_agent=false",
            "-c",
            "features.shell_snapshot=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "features.sleep_tool=false",
            "-c",
            "features.code_mode=false",
            "-c",
            "features.code_mode_host=false",
            "-c",
            "features.code_mode_host_grpc=false",
            "-c",
            "features.code_mode_host_output_truncation=false",
            "-c",
            "features.code_mode_interrupt=false",
            "-c",
            "features.deferred_tool_world_state=false",
            "-c",
            "features.api_key_model_discovery=false",
            "-c",
            'web_search="disabled"',
            "-c",
            f"model_reasoning_effort={json.dumps(reasoning_effort)}",
        ]
        if catalog_path is not None:
            cmd.extend(["-c", f"model_catalog_json={json.dumps(str(catalog_path))}"])
        cmd.append("-")

        env = {
            "PATH": f"{host_home_path / '.pyenv/shims'}:/opt/homebrew/bin:/usr/local/bin:{os.environ.get('PATH', '/usr/bin:/bin')}",
            "HOME": str(codex_home),
            "TMPDIR": str(scratch_dir),
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONUTF8": "1",
            "CODEX_HOME": str(codex_home),
        }
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"):
            if os.environ.get(k):
                env[k] = os.environ[k]

        started_at = datetime.now(timezone.utc).isoformat()
        proc = subprocess.run(
            cmd,
            input=full_prompt,
            text=True,
            capture_output=True,
            env=env,
            timeout=max(60, timeout_seconds),
        )
        finished_at = datetime.now(timezone.utc).isoformat()
        if proc.returncode != 0:
            raise RuntimeError(f"Judge codex exec failed ({proc.returncode}): {(proc.stderr or proc.stdout)[-300:]}")

        raw_msg = last_msg_path.read_text("utf-8").strip() if last_msg_path.is_file() else ""
        parsed = _parse_judge_json_response(raw_msg)

        session_files = sorted(codex_home.rglob("rollout-*.jsonl"))
        sanitized_session = ""
        session_meta: Dict[str, Any] = {}
        if session_files:
            sanitized_session, session_meta = sanitize_codex_session(
                session_files[-1].read_text("utf-8"), ws_dir, tmp_root, host_home_str
            )

        raw_score = float(parsed.get("judge_score_100") or 0.0)
        judge_score_100 = round(max(0.0, min(100.0, raw_score)), 4)
        report = {
            "schema_version": "chuniu.judge_report.v1",
            "run_id": run_id or None,
            "judge_backend": "codex_cli",
            "judge_model": session_meta.get("actual_model") or judge_model,
            "requested_judge_model": judge_model,
            "blind_evaluation": True,
            "artifacts_sha256": artifacts_sha256,
            "started_at": started_at,
            "finished_at": finished_at,
            "judge_turns": session_meta.get("judge_turns"),
            "model_context_window": session_meta.get("model_context_window"),
            "effective_compaction_window": session_meta.get("effective_compaction_window"),
            "token_usage": session_meta.get("token_usage") or {},
            "judge_score_100": judge_score_100,
            "criteria_evaluations": _normalize_criteria_evaluations(parsed.get("criteria_evaluations")),
            "overall_rationale": str(parsed.get("overall_rationale") or ""),
        }
        return report, sanitized_session
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Chuniu Harbor Independent LLM Judge")
    parser.add_argument("--artifacts-dir", required=True)
    parser.add_argument("--verifier-log-dir", required=True)
    parser.add_argument("--run-id", default=os.environ.get("HARBOR_RUN_ID", ""))
    args, _ = parser.parse_known_args()

    here = Path(__file__).resolve().parent
    task_dir = here.parent
    art_dir = Path(args.artifacts_dir)
    log_dir = Path(args.verifier_log_dir)
    scores_path = log_dir / "scores.json"
    if not scores_path.is_file():
        raise SystemExit("judge.py requires scores.json produced by checks.py first")

    scores = json.loads(scores_path.read_text("utf-8"))
    if args.run_id and not scores.get("run_id"):
        scores["run_id"] = args.run_id
    det_score_100 = float(scores.get("score_100") or 0.0)
    det_norm = float(scores.get("normalized_score") or (det_score_100 / 100.0))
    cap_triggered = _detect_cap_triggered(scores)

    cfg = parse_judge_toml(here / "judge.toml")
    judge_model = (
        os.environ.get("CHUNIU_JUDGE_MODEL", "").strip()
        or os.environ.get("JUDGE_MODEL", "").strip()
        or os.environ.get("OPENAI_MODEL", "").strip()
        or str(cfg["model"])
    )
    det_w = float(cfg["deterministic_weight"])
    jdg_w = float(cfg["judge_weight"])
    timeout_sec = int(cfg.get("timeout_seconds") or 600)
    art_sha = compute_artifacts_tree_sha256(art_dir)

    prompt_path = here / "judge-prompt.md"
    prompt_text = (
        prompt_path.read_text("utf-8")
        if prompt_path.is_file()
        else "你是独立的第三方专业评审专家（Judge），请严格依据任务说明、专家参考真值与评分细则客观核查候选交付物。"
    )

    live_flag = os.environ.get("CHUNIU_RUN_LIVE_JUDGE", "").strip() == "1"
    frozen_report_env = os.environ.get("HARBOR_FROZEN_JUDGE_REPORT", "").strip()
    local_saved_report = log_dir / "judge_report.json"

    judge_report: Optional[Dict[str, Any]] = None
    judge_mode = "deterministic_calibration_passthrough"

    has_any_file = art_dir.is_dir() and any(p.is_file() and not p.name.startswith(".") for p in art_dir.rglob("*"))

    if live_flag and has_any_file:
        backend = select_live_judge_backend()
        runner_fn = run_live_http_api_judge if backend == "http" else run_live_codex_judge
        judge_report, sanitized_session = runner_fn(
            task_dir=task_dir,
            artifacts_dir=art_dir,
            det_scores=scores,
            judge_model=judge_model,
            reasoning_effort=str(cfg["reasoning_effort"]),
            prompt_template=prompt_text,
            artifacts_sha256=art_sha,
            run_id=args.run_id or str(scores.get("run_id") or ""),
            timeout_seconds=timeout_sec,
        )
        (log_dir / "judge_report.json").write_text(json.dumps(judge_report, ensure_ascii=False, indent=2) + "\n", "utf-8")
        if sanitized_session:
            (log_dir / "judge_session.jsonl").write_text(sanitized_session, "utf-8")
        judge_mode = "live_independent_llm_judge"
    else:
        if frozen_report_env:
            frozen_path = Path(frozen_report_env)
            if not frozen_path.is_file():
                raise SystemExit(
                    f"FAIL: HARBOR_FROZEN_JUDGE_REPORT file not found: {frozen_path}"
                )
            try:
                loaded = json.loads(frozen_path.read_text("utf-8"))
            except Exception as exc:
                raise SystemExit(
                    f"FAIL: HARBOR_FROZEN_JUDGE_REPORT is not valid JSON ({frozen_path}): {exc}"
                ) from exc
            if not isinstance(loaded, dict):
                raise SystemExit(
                    f"FAIL: HARBOR_FROZEN_JUDGE_REPORT must be a JSON object: {frozen_path}"
                )
            expected_sha = str(loaded.get("artifacts_sha256") or "")
            if expected_sha != art_sha:
                raise SystemExit(
                    f"FAIL: HARBOR_FROZEN_JUDGE_REPORT artifacts_sha256 mismatch "
                    f"(report={expected_sha}, actual={art_sha})"
                )
            judge_report = loaded
            if frozen_path.resolve() != local_saved_report.resolve():
                shutil.copy2(frozen_path, local_saved_report)
            judge_mode = (
                "live_independent_llm_judge"
                if os.environ.get("CHUNIU_JUDGE_LIVE_PRECOMPUTED", "").strip() == "1"
                else "verified_frozen_llm_judge_replay"
            )
        elif local_saved_report.is_file():
            loaded = json.loads(local_saved_report.read_text("utf-8"))
            if loaded.get("artifacts_sha256") == art_sha:
                judge_report = loaded
                judge_mode = (
                    "live_independent_llm_judge"
                    if os.environ.get("CHUNIU_JUDGE_LIVE_PRECOMPUTED", "").strip() == "1"
                    else "verified_frozen_llm_judge_replay"
                )

    prev_reward_json: Dict[str, Any] = {}
    reward_json_path = log_dir / "reward.json"
    if reward_json_path.is_file():
        try:
            loaded_rj = json.loads(reward_json_path.read_text("utf-8"))
            if isinstance(loaded_rj, dict):
                prev_reward_json = {
                    k: float(v)
                    for k, v in loaded_rj.items()
                    if isinstance(v, (int, float)) and not isinstance(v, bool)
                }
        except Exception:
            prev_reward_json = {}

    if judge_report is not None:
        raw_judge_score_100 = round(float(judge_report.get("judge_score_100") or 0.0), 4)
        eff_judge_score_100, capped_evals = build_capped_judge_evaluations(scores, judge_report)
        combined_100 = min(det_score_100, det_w * det_score_100 + jdg_w * eff_judge_score_100)
        if cap_triggered:
            rubric_path = here / "verifier_rubric.json"
            cap_ratio = 0.15
            if rubric_path.is_file():
                rub = json.loads(rubric_path.read_text("utf-8"))
                cap_ratio = float((rub.get("scale") or {}).get("fatal_violation_cap") or 0.15)
            combined_100 = min(combined_100, cap_ratio * 100.0)
        final_100 = round(max(0.0, min(100.0, combined_100)), 4)
        final_norm = round(final_100 / 100.0, 6)
        reward_scale = str(scores.get("reward_scale") or "unit")
        final_reward = final_100 if reward_scale == "percent" else final_norm

        scores["deterministic_score_100"] = round(det_score_100, 4)
        scores["deterministic_normalized_score"] = round(det_norm, 6)
        scores["fatal_cap_triggered"] = cap_triggered
        scores["judge_enabled"] = True
        scores["judge_mode"] = judge_mode
        scores["judge_model"] = judge_report.get("judge_model") or judge_model
        scores["raw_judge_score_100"] = raw_judge_score_100
        scores["judge_score_100"] = eff_judge_score_100
        scores["judge_weights"] = {"deterministic": det_w, "judge": jdg_w}
        scores["judge_usage"] = judge_report.get("token_usage") or {}
        scores["judge_criteria_evaluations"] = capped_evals
        scores["judge_overall_rationale"] = judge_report.get("overall_rationale") or ""
        scores["score_100"] = final_100
        scores["normalized_score"] = final_norm
        scores["reward"] = final_reward

        scores_path.write_text(json.dumps(scores, ensure_ascii=False, indent=2) + "\n", "utf-8")
        (log_dir / "reward.txt").write_text(f"{final_reward:.6f}".rstrip("0").rstrip(".") + "\n", "utf-8")
        numeric_reward_map: Dict[str, float] = {
            **prev_reward_json,
            "reward": float(final_reward),
            "normalized_score": float(final_norm),
            "score_100": float(final_100),
            "deterministic_score_100": round(det_score_100, 4),
            "judge_score_100": float(eff_judge_score_100),
            "raw_judge_score_100": float(raw_judge_score_100),
        }
        reward_json_path.write_text(
            json.dumps(numeric_reward_map, ensure_ascii=False, indent=2) + "\n",
            "utf-8",
        )
    else:
        scores["deterministic_score_100"] = round(det_score_100, 4)
        scores["fatal_cap_triggered"] = cap_triggered
        scores["judge_enabled"] = True
        scores["judge_mode"] = judge_mode
        scores["judge_model"] = judge_model
        scores_path.write_text(json.dumps(scores, ensure_ascii=False, indent=2) + "\n", "utf-8")


if __name__ == "__main__":
    main()
