"""本地交付后处理入口。仅操作私有作者库、隔离缓存和打包副本，不访问业务库。"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import secrets
from zipfile import ZipFile


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint(value):
    return digest(json.dumps(value, sort_keys=True, ensure_ascii=False).encode())


def now():
    return datetime.now(timezone.utc).isoformat()


def save(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


@contextmanager
def locked(root, name):
    with os.fdopen(os.open(root / (name + ".lock"), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def workflow(value):
    return str(uuid.UUID(value))


def registry(root, rows, update=False):
    path = root / "authors.json"
    if path.is_symlink():
        raise ValueError("作者库禁止软链")
    with locked(root, "authors"):
        records = json.loads(path.read_text()) if path.exists() else {}
        seen = set()
        result = []
        for row in rows:
            fields = {"author", "account", "reviewer", "qid"}
            if not isinstance(row, dict) or row.keys() - fields - {"workflow", "expected_version"}:
                raise ValueError("作者绑定字段无效")
            if "workflow" not in row:
                matches = [k for k, r in records.items() if row.get("qid") and r.get("qid") == row["qid"]]
                if len(matches) != 1:
                    raise ValueError("题号未绑定或有多个工作流，请指定 workflow")
                key = matches[0]
            else:
                key = workflow(row["workflow"])
            if key in seen:
                raise ValueError("批次内重复 workflow")
            seen.add(key)
            old = records.get(key, {"workflow": key, "version": 0})
            current = dict(old)
            if update:
                if "expected_version" in row and old["version"] != row["expected_version"]:
                    raise ValueError(f"{key} 绑定版本已变化")
                for field in fields.intersection(row):
                    value = row[field]
                    if value is None:
                        current.pop(field, None)
                    elif isinstance(value, str) and value.strip() and value.isprintable():
                        current[field] = value.strip()
                    else:
                        raise ValueError(f"{field} 无效")
                if not current.get("author"):
                    raise ValueError("绑定需要实际作者")
                if current["author"] != old.get("author") and "account" not in row:
                    current.pop("account", None)
                if current != old:
                    current.update(version=old["version"] + 1, updated_at=now())
                    records[key] = current
            result.append(current)
        if not result:
            raise ValueError("缺少题目")
        if update:
            save(path, records)
        return result


def snapshot(path):
    return digest(path.read_bytes())


def source_record(label, options):
    """按锁定版本保存外部出处。填报时间与软件实测时间分列，禁止回填为 Office 历史。"""
    if "source_record" not in options:
        return None
    record = options["source_record"]
    if (not options.get("sha256") or not isinstance(record, dict)
            or record.keys() - {"evidence", "created", "modified", "editing_minutes"}
            or not isinstance(record.get("evidence"), str) or not record["evidence"].strip()):
        raise ValueError(f"{label} 来源记录须绑定 sha256 和证据编号")
    if "editing_minutes" in record:
        minutes = record["editing_minutes"]
        if type(minutes) is not int or minutes < 0:
            raise ValueError(f"{label} 编辑分钟数须为非负整数")
    stamps = []
    for key in ("created", "modified"):
        if key in record:
            try:
                stamp = datetime.fromisoformat(record[key])
            except (TypeError, ValueError) as exc:
                raise ValueError(f"{label} 来源时间格式错误") from exc
            if not stamp.tzinfo or stamp > datetime.now(timezone.utc):
                raise ValueError(f"{label} 来源时间须含时区且不得在未来")
            stamps.append(stamp)
    if len(stamps) == 2 and stamps[0] > stamps[1]:
        raise ValueError(f"{label} 来源创建时间晚于修改时间")
    return record


def answer_metadata(label, options, binding):
    properties = options.get("properties", {})
    notes = options.get("comments", [])
    if "properties" not in options and "comments" not in options:
        return {}, []
    if not label.startswith("answers/") or not options.get("sha256"):
        raise ValueError(f"{label} 署名、用途及批注仅限锁定来源的标答")
    if not isinstance(properties, dict) or not isinstance(notes, list):
        raise ValueError(f"{label} 属性或批注格式无效")
    if "properties" in options:
        allowed = {"title", "subject", "description", "author"}
        if "title" not in properties or properties.keys() - allowed:
            raise ValueError(f"{label} 请逐件提供 title，可选 subject、description、author")
        properties = dict(properties)
        for opt_key in ("subject", "description"):
            if opt_key in properties and (not isinstance(properties[opt_key], str) or not properties[opt_key].strip()):
                properties.pop(opt_key)
        if any(not isinstance(v, str) or not v.strip() or not v.isprintable() for v in properties.values()):
            raise ValueError(f"{label} 属性须为非空单行文本")
        if "author" in properties:
            if properties.pop("author") != "binding" or not binding.get("author"):
                raise ValueError(f"{label} 作者须引用已确认的绑定")
            properties["creator"] = binding["author"]
    if notes and not label.lower().endswith(".docx"):
        raise ValueError("批注仅适用于标答 DOCX")
    for note in notes:
        if (not isinstance(note, dict) or note.keys() != {"anchor", "text"}
                or not all(isinstance(v, str) and v.strip() for v in note.values())):
            raise ValueError(f"{label} 批注需要 anchor 和 text")
    return properties, notes


def process(request):
    started_at, start = now(), time.monotonic()
    from office_verify import (PROCESSOR, apply_ooxml_metadata, document_properties, generate_random_metadata,
                               inspect_package, normalize_pdf_metadata, prepare_sheet, prepare_word,
                               resolve_author_suite_profile, resolve_modifier, verify, pdf_pages, word_body)
    from attachment_review import compare_body, word_body as current_text
    root = Path(request["root"])
    key = workflow(request["workflow"])
    binding, = registry(root, [{"workflow": key}])
    engine = request["engine"]
    plan = request.get("plan", {})
    native_history = request.get("native_history") is True
    if not isinstance(plan, dict):
        raise ValueError("处理计划应为以 answers/文件名 或 inputs/文件名 为键的对象")
    # 只使用调用方刚复制并校验过的文件，计划不能注入路径。
    sources = {f"{role}/{p.name}": p for role, folder in request["dirs"].items()
               for p in Path(folder).iterdir()}
    if plan.keys() - sources.keys():
        raise ValueError("处理计划含不存在的文件")
    if any(p.is_symlink() or not p.is_file() for p in sources.values()):
        raise ValueError("附件须为普通文件")
    base = root / key
    if base.is_symlink():
        raise ValueError("缓存目录禁止软链")
    base.mkdir(exist_ok=True)
    with locked(base, "processing"), tempfile.TemporaryDirectory(dir=base) as temp:
        work = Path(temp)
        profile = work / "profile"
        (profile / "user").mkdir(parents=True)
        # LibreOffice 用户偏好，仅对临时配置生效。0 = 始终重算 OOXML。
        (profile / "user/registrymodifications.xcu").write_text(
            '<oor:items xmlns:oor="http://openoffice.org/2001/registry">'
            '<item oor:path="/org.openoffice.Office.Calc/Formula/Load">'
            '<prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop></item></oor:items>')
        cmd = [engine, "-env:UserInstallation=" + profile.as_uri(), "--headless", "--norestore",
               "--nodefault", "--nofirststartwizard"]
        env = {k: os.environ[k] for k in ("PATH", "FONTCONFIG_FILE", "LANG", "LC_ALL", "SystemRoot") if k in os.environ}
        env.update(HOME=temp, TMPDIR=temp, SAL_USE_VCLPLUGIN="svp")
        version = subprocess.check_output(cmd + ["--version"], env=env, text=True).strip()
        renderer = [version, snapshot(Path(__file__)), snapshot(Path(__file__).with_name("office_verify.py")),
                    snapshot(Path(__file__).with_name("attachment_review.py"))]
        original, edited, stored, before, after = [work / n for n in ("original", "edited", "stored", "before", "after")]
        tracked = work / "tracked"
        for folder in (original, edited, stored, before, after, tracked):
            folder.mkdir()

        def convert(folder, files, fmt):
            files = list(files)
            if not files:
                return
            subprocess.run(cmd + ["--convert-to", fmt, "--outdir", str(folder), *map(str, files)],
                           env=env, capture_output=True, check=True)
            for p in files:
                output = folder / (p.stem + "." + fmt)
                if not output.is_file() or not output.stat().st_size:
                    raise ValueError(f"{p.name} 转换失败，未产出 {fmt}")

        tasks = []
        outputs = {}
        reports = []
        claimed = set()
        retained = set()
        expected_properties = {}
        old_creators = {}
        used_binding_authors = {}
        # 同一次隔离引擎调用共用处理会话。复用件沿用首次核验的记录。
        session_id = str(uuid.uuid4())
        sessions = {}
        declared = {}
        complete_properties = any(isinstance(item, dict) and "properties" in item for item in plan.values())
        for i, (label, src) in enumerate(sources.items()):
            if label.startswith("inputs/") and label not in plan:
                continue
            ext = src.suffix.lower()
            options = plan.get(label, {})
            if not isinstance(options, dict) or options.keys() - {"pdf", "edits", "sha256", "properties", "comments", "source_record"}:
                raise ValueError(f"{label} 计划字段无效")
            source_hash = snapshot(src)
            if "sha256" in options and options["sha256"] != source_hash:
                raise ValueError(f"{label} 来源版本已变化")
            record = source_record(label, options)
            if record:
                declared[label] = record
                if options.keys() == {"sha256", "source_record"} and label.startswith("inputs/"):
                    continue
            if ext not in (".docx", ".xlsx"):
                if options and not (record and options.keys() == {"sha256", "source_record"}):
                    raise ValueError("仅支持 DOCX/XLSX 处理计划")
                continue
            if complete_properties and label.startswith("answers/") and "properties" not in options:
                raise ValueError(f"{label} 缺少分件属性")
            properties, notes = answer_metadata(label, options, binding)
            pdf = options.get("pdf", False)
            if type(pdf) is not bool:
                raise ValueError("pdf 应为布尔值")
            if pdf:
                target = src.with_suffix(".pdf")
                if target in claimed:
                    raise ValueError("PDF 输出重名")
                claimed.add(target)
            elif src.with_suffix(".pdf").exists():
                raise ValueError(f"{label} 有同名 PDF，请明确指定 pdf:true 联动生成或单独提供原件")
            edits = options.get("edits", [])
            if not isinstance(edits, list) or (edits and (ext != ".docx" or "sha256" not in options)):
                raise ValueError("正文修改仅支持绑定 sha256 的 DOCX")
            replacements = []
            for edit in edits:
                if not isinstance(edit, dict):
                    raise ValueError("每项编辑须为对象")
                if set(edit) == {"old", "binding"} and label.startswith("answers/") and edit["binding"] in ("author", "reviewer"):
                    value = binding.get(edit["binding"])
                elif set(edit) == {"delete"} and label.startswith("answers/"):
                    if not isinstance(edit["delete"], str) or not edit["delete"].strip():
                        raise ValueError("删除须指定非空原文")
                    replacements.append((edit["delete"], ""))
                    continue
                elif set(edit) == {"old", "new"}:
                    value = edit["new"]
                else:
                    raise ValueError("仅标答允许使用作者或审核人字段")
                if not isinstance(value, str) or not value.strip() or not isinstance(edit["old"], str) or not edit["old"]:
                    raise ValueError("修改内容或指定人员缺失")
                if edit["old"] != value:
                    replacements.append((edit["old"], value))
            cache = base / fingerprint([renderer, label, source_hash, replacements, properties, notes, native_history])
            if cache.is_symlink():
                raise ValueError("禁止软链缓存")
            p = original / (str(i) + ext)
            tasks.append((label, src, p, cache, pdf))
            if cache.exists():
                validate_cache(cache, ext)
                continue
            session = dict(id=session_id, processor=PROCESSOR, started_at=now(), revisions=[])
            sessions[p.name] = session
            shutil.copyfile(src, p)
            inspect_package(p)
            old_doc_props = document_properties(p)
            old_creators[p.name] = old_doc_props.get("creator", "")
            used_binding_author = bool(
                properties.get("creator")
                or any(isinstance(edit, dict) and edit.get("binding") == "author" for edit in edits)
            )
            used_binding_authors[p.name] = used_binding_author
            fallback_author = binding.get("author") if used_binding_author else None
            if properties:
                if old_doc_props.get("creator") and old_doc_props["creator"] != properties.get("creator", old_doc_props["creator"]):
                    raise ValueError(f"{label} 原作者与绑定不同，请核对来源")
                if all(old_doc_props.get(k) == v for k, v in properties.items()):
                    properties = {}
            expected_properties[p.name] = properties
            if properties or notes or replacements:
                with ZipFile(p) as archive:
                    if any(name.startswith("_xmlsignatures/") for name in archive.namelist()):
                        raise ValueError(f"{label} 带数字签名，拒绝改写")
            if ext == ".docx":
                # 仅验证或导出 PDF 时，避免另存破坏原生批注、修订和签署信息。
                if not (replacements or notes or properties) and not any(part[3] for part in word_body(p).values()):
                    retained.add(p.name)
                    shutil.copyfile(p, stored / p.name)
                else:
                    revision = tracked / p.name if label.startswith("answers/") else None
                    session["revisions"] = prepare_word(p, edited / p.name, replacements, properties, notes, revision, fallback_author=fallback_author, native_history=native_history)
            elif properties:
                prepare_sheet(p, edited / p.name, properties, fallback_author=fallback_author, native_history=native_history)
            else:
                shutil.copyfile(p, edited / p.name)

        convert(before, original.iterdir(), "pdf")
        for fmt in ("docx", "xlsx"):
            convert(stored, edited.glob("*." + fmt), fmt)
        # 先核对重新保存的文件，再由另一个无界面进程打开这个版本并生成 PDF。
        checks = {}
        file_meta = {}
        rng = secrets.SystemRandom()
        now_utc = datetime.now(timezone.utc).replace(microsecond=0)
        workflow_anchor_dt = now_utc - timedelta(hours=rng.randint(2, 42), minutes=rng.randint(0, 59), seconds=rng.randint(0, 59))
        used_modified = set()
        for label, src, p, cache, pdf in tasks:
            if cache.exists():
                continue
            try:
                properties = expected_properties[p.name]
                expected_modifier = PROCESSOR if native_history else resolve_modifier(
                    properties,
                    old_creators.get(p.name, ""),
                    binding.get("author") if used_binding_authors.get(p.name) else None,
                )
                # 表格必须与原始来源对照，避免以重存后丢失的缓存或结构为基准。
                expected = p if p.name in retained or p.suffix == ".xlsx" else edited / p.name
                result = stored / p.name
                check = verify(
                    expected,
                    result,
                    p,
                    comment_author=expected_modifier if not native_history and expected_modifier != PROCESSOR else None,
                )
                if p.suffix == ".xlsx" and not properties and not check["recalculated_changes"]:
                    # 已实际重算并比对。保留原工作簿，避免无效另存覆盖作者的编辑记录。
                    shutil.copyfile(p, result)
                    retained.add(p.name)
                    check["after"] = check["before"]
                    check["property_changes"] = []
                if p.name in retained and snapshot(result) != snapshot(p):
                    raise ValueError("保留件与来源摘要不同")
                if not native_history and p.name not in retained:
                    meta = generate_random_metadata(now_dt=now_utc, anchor_dt=workflow_anchor_dt, used_modified=used_modified)
                    suite = resolve_author_suite_profile(expected_modifier if expected_modifier != PROCESSOR else binding.get("author", ""))
                    if p.suffix.lower() == ".xlsx":
                        app_name, app_ver = suite["xlsx_app"], suite["xlsx_ver"]
                    else:
                        app_name, app_ver = suite["docx_app"], suite["docx_ver"]
                    apply_ooxml_metadata(
                        result,
                        created=meta["created"],
                        modified=meta["modified"],
                        revision=meta["revision"],
                        editing_minutes=meta["editing_minutes"],
                        modifier=expected_modifier,
                        properties=properties if properties else {},
                        application=app_name,
                        app_version=app_ver,
                    )
                    file_meta[p.name] = (meta, suite, expected_modifier, properties)
                    check["after"] = inspect_package(result)
                    check["property_changes"] = [k for k in check["before"] if check["before"][k] != check["after"][k]]
                if properties:
                    actual = document_properties(result)
                    for field, value in (properties | {"modifier": expected_modifier}).items():
                        if actual.get(field) != value:
                            raise ValueError(f"保存后 {field} 与指定属性不一致")
                    for opt_field in ("subject", "description"):
                        if opt_field not in properties and actual.get(opt_field):
                            raise ValueError(f"保存后未清理 {opt_field}")
                check["property_updates"] = sorted(properties)
                check["retained"] = p.name in retained
                checks[p.name] = check
            except Exception as e:
                raise ValueError(f"{label} 保存后核验失败：{e}") from e
        convert(after, stored.iterdir(), "pdf")
        for label, src, p, cache, pdf in tasks:
            reused = cache.exists()
            if not reused:
                name = p.stem + ".pdf"
                if not native_history and p.name in file_meta:
                    meta, suite, expected_modifier, properties = file_meta[p.name]
                    normalize_pdf_metadata(
                        after / name,
                        title=(properties or {}).get("title") or src.stem,
                        author=(properties or {}).get("creator") or (expected_modifier if expected_modifier != PROCESSOR else ""),
                        subject=(properties or {}).get("subject") or "",
                        creator=suite["pdf_creator"],
                        producer=suite["pdf_producer"],
                        modified_iso=meta["modified"],
                        now_dt=now_utc,
                    )
                pages = [pdf_pages(d / name) for d in (before, after)]
                if pages[0] != pages[1] and (p.suffix != ".xlsx" or pdf):
                    raise ValueError(f"{label} 分页变化 {pages}，需复核")
                stage = work / cache.name
                stage.mkdir()
                shutil.copyfile(stored / p.name, stage / ("result" + p.suffix))
                shutil.copyfile(after / name, stage / "result.pdf")
                if p.suffix == ".docx" and plan.get(label, {}).get("edits") and not checks[p.name]["retained"]:
                    compare_body(current_text(p)[0], current_text(stored / p.name)[0], stage / "changes.docx")
                    if (tracked / p.name).exists():
                        shutil.copyfile(tracked / p.name, stage / "tracked.docx")
                report = dict(checks[p.name], pages=pages, engine=version, processed_at=now(),
                              processing_session=sessions[p.name],
                              source_sha256=snapshot(src), hashes={f.name: snapshot(f) for f in stage.iterdir()})
                save(stage / "check.json", report)
                stage.rename(cache)
            report = validate_cache(cache, p.suffix)
            comparison = str(cache / "changes.docx") if "changes.docx" in report["hashes"] else None
            revision = str(cache / "tracked.docx") if "tracked.docx" in report["hashes"] else None
            reports.append(dict(report, file=label, reused=reused, pdf=pdf, comparison=comparison, tracked_copy=revision))
            outputs[src] = cache / ("result" + p.suffix)
            if pdf:
                outputs[src.with_suffix(".pdf")] = cache / "result.pdf"
        source_files = {label: snapshot(path) for label, path in sources.items()}
        for dest, result in outputs.items():
            shutil.copyfile(result, dest)
        files = {f"{role}/{p.name}": snapshot(p) for role, folder in request["dirs"].items()
                 for p in Path(folder).iterdir()}
        stamp = fingerprint([request.get("attempt"), binding, source_files, files, plan, renderer])
        receipt = base / (stamp + ".json")
        if registry(root, [{"workflow": key}])[0] != binding:
            raise ValueError("处理期间作者绑定变更，请重新打包")
        if receipt.is_symlink():
            raise ValueError("禁止软链回执")
        if receipt.exists():
            saved = json.loads(receipt.read_text())
            if (saved.get("workflow") != key or saved.get("binding") != binding or saved.get("sources") != source_files
                    or saved.get("files") != files or saved.get("attempt") != request.get("attempt")):
                raise ValueError("交付回执与本次版本不符")
        else:
            save(receipt, dict(binding=binding, processor=version, workflow=key, attempt=request.get("attempt"),
                               declared_sources=declared, started_at=started_at,
                               processing_ms=round((time.monotonic()-start)*1000),
                               generated_at=now(), sources=source_files, files=files, documents=reports))
        return dict(receipt=str(receipt), version=stamp, binding_version=binding["version"],
                    processed=len(tasks), retained=sum(r["retained"] for r in reports),
                    reused=sum(r["reused"] for r in reports))


def validate_cache(folder, ext):
    for name in ("check.json", "result" + ext, "result.pdf"):
        if (folder / name).is_symlink():
            raise ValueError("缓存禁止软链")
    report = json.loads((folder / "check.json").read_text())
    names = ["result" + ext, "result.pdf"]
    for extra in ("changes.docx", "tracked.docx"):
        if extra in report["hashes"] or (folder / extra).exists():
            names.append(extra)
    for name in names:
        if (folder / name).is_symlink():
            raise ValueError("缓存禁止软链")
        if not (folder / name).is_file() or report["hashes"].get(name) != snapshot(folder / name):
            raise ValueError("缓存摘要不符，请隔离损坏缓存")
    return report


if __name__ == "__main__":
    os.umask(0o077)
    sys.path.insert(0, str(Path(__file__).parent))
    try:
        data = json.loads(Path(sys.argv[1]).read_text()) if len(sys.argv) > 1 else json.load(sys.stdin)
        if data["action"] == "process":
            response = process(data)
        else:
            response = registry(Path(data["root"]), data["bindings"], data["action"] == "set")
        print(json.dumps(response, ensure_ascii=False))
    except Exception as error:
        sys.exit(str(error))

