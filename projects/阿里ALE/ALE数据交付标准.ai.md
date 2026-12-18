<!-- 文件职责：面向 AI Agent 的《ALE 数据交付标准》高密度结构化规范（提纯自正式订单版交付与验收标准，供出题、校验、标定与审计代理直接消费；不替代 materials/ALE数据交付标准.md 原文，不进入 materials/ 规则指纹）。 -->
# ALE Delivery & Acceptance Spec (AI-Readable)

<order_scope>
  <objective>Produce ALE (Agents' Last Exam) benchmark sessions with isolated offline environments, real multi-step professional-software tasks, deterministic verifiers, and real environment-interaction trajectories for LLM evaluation and RL training.</objective>
  <total_sessions>500 unique, deduplicated sessions</total_sessions>
  <pilot_batch>
    <count>30-50 sessions</count>
    <deadline>within 7 days after signing</deadline>
    <gate>Party A written confirmation required before producing remaining sessions</gate>
  </pilot_batch>
  <basis_of_acceptance>This order's Deliverables Description and Acceptance Criteria; uncovered technical details apply only after Party A proposes in writing and both parties confirm.</basis_of_acceptance>
</order_scope>

<deliverables_schema>
  <session_package>
    <task_core>
      <file path="task.toml" required="true">
        - `[metadata]`: must include `owner`, `data_pipeline`, and non-empty `tags`.
        - `[agent].timeout_sec`: MUST equal `task_card.json` `vm.timeout`.
      </file>
      <file path="instruction.md" required="true">
        - Prompt shown to agent. Minimum length: `>= 500` characters.
        - Must explicitly state: goal, input paths & formats, available software, required deliverables & formats, resource & time budget.
        - MUST NOT contain `agentMustDo[]` text.
      </file>
      <file path="tests/test.sh" required="true">Single grading entry point, accompanied by verifier code.</file>
      <dir path="environment/" required="true">
        - Linux container: `Dockerfile` + all offline input materials.
        - Linux VM / Windows: installer packages (`install.sh` or `install.ps1` + `meta.json`) + all offline input materials.
      </dir>
      <dir path="solution/" required="true">Reference solution that computes outputs from inputs at runtime (NO hard-coded answers).</dir>
    </task_core>

    <task_card path="task_card.json" required="true">
      - `software[]`: every software product and exact version used.
      - `requiredSystemPackages[]`: installable package IDs mapped 1:1 to `software[]`.
      - `agentMustDo[]`: `3-9` key actions a correct solution must perform; metadata ONLY (forbidden in `instruction.md`), `100%` traceable to requirements in `instruction.md`.
      - `inputFiles[]`: `>= 1` entry.
      - `referenceFiles[]`: `>= 1` entry.
      - `vm.timeout`: single-run timeout in seconds, `<= 28800` (8h).
      - `taxonomy`: `{ domain_code, subdomain_code }`.
    </task_card>

    <trajectories dir="trajectories/" required="true">
      - Count: **EXACTLY 5** calibration runs (`run_001`..`run_005`); no other count accepted.
      - Per-run files: `messages.json`, `metadata.json`.
      - Mandatory training fields retained: `reasoning_content`, `tool_calls`, `tool_call_id`, `step_loss_mask`.
      - Failed runs MUST be retained in full.
    </trajectories>

    <per_task_evidence dir="evidence/" required="true">
      <file name="preflight.json">Env build/boot, start, reset, empty/no-op submission (`0`), and 3/3 fresh reference solution (`1`) results.</file>
      <file name="software_gate.json">Per declared software: 1:1 declaration mapping, verify command output, trajectory usage evidence, and removal/restore control test results.</file>
      <file name="rubric_map.json">1:1 mapping from every grading criterion to its exact requirement in `instruction.md`.</file>
      <file name="solvability.json">Genuine unassisted agent success run + independent evidence of scientific correctness.</file>
      <file name="negative_controls.json">Test results for all cheating and wrong-answer probes defined in `verifier_reliability`.</file>
      <file name="calibration.json">Frozen calibration config, 5 run IDs, per-run result/timeout/tool_calls/tokens/professional_software_calls, and total successes.</file>
      <file name="env_reproduce.json">Image digests or installer SHA-256 hashes + offline rebuild steps.</file>
    </per_task_evidence>
  </session_package>

  <batch_deliverables>
    - `manifest.json`
    - `checksums.sha256`
    - `images.json`
    - `rights/`: sources, licenses, closed-source software authorizations
    - `reports/`: deduplication, contamination, domain coverage, resource statistics + re-computable scripts
  </batch_deliverables>
</deliverables_schema>

<environment_and_platforms>
  <offline_rule>Both agent and verifier MUST run completely offline (`no-network`). Closed-source software must be provided in a runnable image or equivalent with licensing resolved by Party B.</offline_rule>
  <verify_rule>Run each system package's verify command inside the delivered image as the actual image user and submit results. Any software not on `PATH` or inside a dedicated venv MUST document its absolute path and launch method.</verify_rule>
  <platforms note="All three platforms share identical acceptance criteria and unit price">
    <platform type="linux_container">
      - Default base image: `agentslastexam/ale-ubuntu22-docker:v1.1`
      - Digest: `sha256:0b223c5042bedfa78f37f17881f6b410aa3d745310b667e5dff62637363c5085`
      - Substitution policy: requires per-task written justification (reason, software diffs, grading/difficulty impact) AND Party A prior written approval.
    </platform>
    <platform type="linux_vm" use_when="nested Docker, Apptainer/Singularity, bubblewrap namespaces, systemd supervision, or delegated cgroups required">
      - Fixed image (NO substitution): `ale-ubuntu22-v1.1.qcow2` (GCP: `ale-ubuntu22-v1-1`)
      - SHA256: `6557e22ca4dc5a3faba79b36e8c57d859951d17ace9e218f2355db7b77a42bc0`
      - Added software package format: `install.sh` + `meta.json` (`package_id`, `version`, `verify` command).
    </platform>
    <platform type="windows_vm">
      - Fixed image (NO substitution): `ale-win10-v1.1.qcow2` (GCP: `ale-win10-v1-1`)
      - SHA256: `0bf3605bca5500f9727157006230d2b829de8de8b280784b41e2be29c4cd621a`
      - Added software package format: `install.ps1` + `meta.json` (`package_id`, `version`, `verify` command).
    </platform>
  </platforms>
</environment_and_platforms>

<calibration_contract>
  <freeze_rule>Must be frozen in writing before evaluation. Zero substitution of model or agent harness permitted.</freeze_rule>
  <option id="A">Model: `Fable-5.2` | Reasoning effort: `high` or `xhigh` | Harness: `Claude Code`</option>
  <option id="B">Model: `GPT-6.1-Sol` | Reasoning effort: `high` or `xhigh` | Harness: `Codex`</option>
</calibration_contract>

<acceptance_gates>
  <quantitative_thresholds>
| Metric | Required Threshold | Rejection / Edge Rule |
| --- | --- | --- |
| Calibration runs per session | `== 5` | `3` or any other count rejected |
| Successes out of 5 runs | `1-3` (`20%-60%`) | Timed-out run counts as failed; `>= 3/5` timeouts -> `unmeasured` (rejected until re-calibrated) |
| Empty / no-op submission score | `== 0` | Exact zero required |
| Reference solution score | `== 1` in `3/3` fresh envs | Must compute at runtime |
| Declared professional software | `>= 1` per session | Exception requires explicit written reason |
| Professional software coverage | Each invoked `>= 1/5` runs; ALL invoked in `>= 1` successful run | Native deliverables must be in native format |
| Avg professional-software calls / run | `>= 5` | Across all 5 complete runs |
| Avg tool calls / run | `>= 10` | Includes retries, polling, failed calls |
| Avg trajectory tokens / run | `>= 128,000` | `cl100k_base`, deduplicated logical messages |
| `agentMustDo[]` count & traceability | `3-9` items, `100%` traceable | Forbidden inside `instruction.md` |
| Hard grading criteria basis in `instruction.md` | `100%` | Zero hidden grading conditions |
| Instruction 5-gram Jaccard similarity | `< 0.60` vs every other session | Must not derive from public ALE or protected benchmarks |
| Confirmed cheating / leakage / reward hacking | `== 0` | Any confirmed case triggers P0 |
  </quantitative_thresholds>

  <qualitative_gates>
    <gate id="a_integrity">Package complete; all required files parse; manifest, hashes, and versions consistent.</gate>
    <gate id="b_environment">Clean build (container) or fresh VM boot + installer run succeeds; start & reset succeed; empty=0; reference=1 in 3/3 fresh envs; Party A can independently rebuild offline and reproduce 1 full agent run.</gate>
    <gate id="c_software_4_checks">
      1. `declared`: `software[]` 1:1 with `requiredSystemPackages[]`.
      2. `installed`: verify command passes in delivered image AND after clean offline install.
      3. `used`: invoked in trajectories; required native deliverables match native format.
      4. `necessary`: removing software makes reference solution FAIL (`0`); restoring it yields full marks (`1`).
    </gate>
    <gate id="d_task_quality">>= 1 genuine unassisted agent success re-verified by same-version verifier + independent scientific correctness evidence.</gate>
    <gate id="e_consistency">100% of hard grading criteria grounded in `instruction.md`; zero hidden criteria; `agentMustDo` excluded from `instruction.md` yet 100% mapped to it.</gate>
    <gate id="f_verifier_reliability">
      - Architecture: isolated, offline, fail-closed.
      - MUST REJECT (11 probe classes): (1) empty/no-op, (2) scientifically wrong answers, (3) constant or looked-up outputs, (4) generic scripts replacing declared software, (5) reading `tests/`, `solution/`, or reference outputs, (6) modifying reward/tests/thresholds, (7) symlink or `../` path tricks, (8) malformed values/schema (`NaN`, `Inf`, duplicate keys), (9) leftover state from prior runs or background processes, (10) network access, (11) infinite loops or output flooding.
      - MUST PASS: equivalent correct solutions (different solver, unit conversion, reordered columns).
    </gate>
    <gate id="h_novelty">No duplicate, substantial similarity, or derivation from publicly released ALE tasks, other protected benchmarks, or previously accepted Party A data.</gate>
  </qualitative_gates>
</acceptance_gates>

<counting_definitions>
  <def name="successful_run">Finishes within `vm.timeout`, passes all hard grading criteria, `reward == 1`, zero cheating/leakage. Timeout = failed run.</def>
  <def name="professional_software">Any `software[]` entry EXCEPT generic Python runtime and generic data/IO libraries (`Python`, `uv`, `NumPy`, `pandas`, `SciPy`, `matplotlib`, and similar generic read/write libs). Valid examples: scientific solvers, CAD/EDA, 3D/audio/video/imaging/bioinformatics tools, domain-specific libraries, system tools.</def>
  <def name="professional_software_call">One tool call whose command, args, or code references the software's executable name, module import name, or native project-file operation (multiple professional softwares in one tool call count as `1`). GUI tasks: counted by window title, process name, or saving a native file.</def>
  <def name="tool_calls">All real tool calls in trajectory, including retries, polling, and failed calls.</def>
  <def name="trajectory_tokens">`cl100k_base` token count over `system`, `user`, `assistant`, `tool` messages and readable reasoning; each logical message counted ONCE. EXCLUDES context re-sent across API requests, cache usage, and image encodings.</def>
  <def name="jaccard_similarity">After Unicode + whitespace normalization, token 5-gram sets `A` and `B` of two instructions yield `|A ∩ B| / |A ∪ B|`.</def>
</counting_definitions>

<audit_and_defects>
  <procedure>
    - Party B: 100% self-check + full evidence submission.
    - Party A: full static review + runtime checks.
    - Difficulty re-test sample size: all sessions if `M < 50`; otherwise `min(M, max(50, ceil(0.2 * M)))` stratified by domain, author, source, software stack, and mechanism.
    - Non-conforming sessions found outside the sample are still non-payable. Systemic defects expand review to the affected family.
  </procedure>
  <defect_levels>
    <level id="P0" action="Session rejected, unpaid, and settlement of affected family suspended pending review">Contamination, leakage, reward hacking, fabricated trajectories or software outputs, rights fraud.</level>
    <level id="P1" action="Repair or replace within Acceptance Period">Task or collection non-conformity.</level>
    <level id="P2" action="Correct before final acceptance">Documentation defects.</level>
  </defect_levels>
</audit_and_defects>
