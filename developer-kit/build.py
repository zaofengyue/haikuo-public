#!/usr/bin/env python3
"""生成海阔第三方订阅目录（schema 2）。

用法：python3 build.py
  src/<英文名>.json  规则文件（含 title、author、整数 version、find_rule）
  meta.json          仓库信息及各规则的分类、简介、更新日志（首次运行生成模板）
  dist/              输出目录，整个部署到 HTTPS。请纳入 git，不要手动删除
"""
import hashlib, json, os, re, sys, tempfile
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC, DIST, META = ROOT / "src", ROOT / "dist", ROOT / "meta.json"
NAME = re.compile(r"[a-z][a-z0-9-]{0,39}")
RESERVED = {"海阔仓库公开版", "海阔仓库"}
MAX_INT = 2147483647
MAX_HISTORY = 10


def fail(msg):
    sys.exit("错误：" + msg)


def load(path):
    try:
        return json.loads(path.read_bytes().decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        fail(f"{path.name} 不是无 BOM 的 UTF-8 JSON：{e}")


def text(value, label, banned=r"[<>\r\n￥]"):
    # 长度按 JavaScript 的 UTF-16 单位计算，与客户端一致
    if (not isinstance(value, str) or not value.strip() or value != value.strip()
            or len(value.encode("utf-16-le")) // 2 >= 512 or re.search(banned, value)):
        fail(f"{label} 为空、过长、首尾有空格或含禁用字符")
    return value


def old_files(old):
    """仅信任由规则 ID 推导出的路径，不按旧目录中的任意路径删除文件。"""
    owned = {}
    for rule in old["rules"]:
        parts = rule["id"].split("/")
        if len(parts) != 2 or not all(NAME.fullmatch(p) for p in parts):
            fail("旧目录规则 ID 异常")
        stem = "rules/" + "-".join(parts)
        last = MAX_INT + 1
        for m in [rule, *rule.get("history", [])]:
            v = m["version"]
            if type(v) is not int or not 0 <= v < last:
                fail(f"{stem} 旧版本顺序异常")
            last = v
            path = stem + ("" if m is rule else f"-v{v}") + ".json"
            if m["path"] != path or path in owned:
                fail(f"旧目录文件名冲突或路径异常 {path}")
            owned[path] = m
    return owned


def verify_file(meta):
    file = DIST / meta["path"]
    if not file.is_file() or file.is_symlink() or file.resolve() != file:
        fail(f"已发布文件缺失或路径异常 {file.name}")
    data = file.read_bytes()
    if len(data) != meta["size"] or hashlib.sha256(data).hexdigest() != meta["sha256"]:
        fail(f"{file.name} 与上次发布的内容不一致，请先核对")
    return data


def publish(writes, obsolete, output):
    # 校验完成后再替换文件。写入失败时连同下架的正文一起恢复。
    with ExitStack() as cleanup:
        def reserve(file):
            with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as tmp:
                path = Path(tmp.name)
            cleanup.callback(path.unlink, missing_ok=True)
            return path

        (DIST / "rules").mkdir(parents=True, exist_ok=True)
        staged = {}
        for name, data in {**writes, "index.json": output}.items():
            file = DIST / name
            if file.is_file() and file.read_bytes() == data:
                continue
            staged[file] = reserve(file)
            staged[file].write_bytes(data)
        undo = []
        try:
            for file in [*obsolete, *staged]:
                backup = None
                if file.exists():
                    backup = reserve(file)
                    os.replace(file, backup)
                undo.append((file, backup))
                if file in staged:
                    os.replace(staged[file], file)
        except BaseException:
            for file, backup in reversed(undo):
                if backup is None:
                    file.unlink(missing_ok=True)
                else:
                    os.replace(backup, file)
            raise


def main():
    if not META.exists():
        META.write_text(json.dumps({
            "name": "开发者订阅", "author": "R", "sourceId": "dev",
            "rules": {"example": {"category": "工具", "note": "一句话简介", "changelog": ""}}
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        SRC.mkdir(exist_ok=True)
        fail("已生成 meta.json 和 src/，填好后再运行")

    meta = load(META)
    sid = meta.get("sourceId", "")
    if not NAME.fullmatch(sid):
        fail("sourceId 只能用小写字母开头的字母、数字、连字符")
    strict = r"[<>\x00-\x1f￥]"
    repo = {k: text(meta.get(k), k, strict) for k in ("name", "author")}

    index_file = DIST / "index.json"
    if not SRC.is_dir():
        fail("src/ 缺失，已停止构建。全部下架时请保留空的 src/ 目录")
    for path in (DIST, DIST / "rules", index_file):
        if path.is_symlink() or path.resolve() != path:
            fail(f"发布目录不允许链接 {path}")
    old = load(index_file) if index_file.exists() else {"version": 0, "rules": []}
    owned = old_files(old)
    for file in (DIST / "rules").glob("*"):
        if file.is_symlink() or file.resolve() != file or file.relative_to(DIST).as_posix() not in owned:
            fail(f"发现未受管理的发布文件，请先核对 {file.name}")
    for meta_file in owned.values():
        verify_file(meta_file)
    previous = {r["id"]: r for r in old["rules"]}

    rules, writes, titles = [], {}, set()
    for file in sorted(SRC.glob("*.json")):
        if not NAME.fullmatch(file.stem):
            fail(f"文件名 {file.name} 只能用小写字母开头的字母、数字、连字符")
        data = file.read_bytes()
        if len(data) > 1048576:
            fail(f"{file.name} 超过 1 MiB")
        rule = load(file)
        info = meta.get("rules", {}).get(file.stem)
        if info is None:
            fail(f"meta.json 缺少 rules.{file.stem}")
        title = text(rule.get("title"), f"{file.name} title", r"[<>\x00-\x1f\x7f#￥]")
        if title in RESERVED or title in titles:
            fail(f"标题「{title}」重复或为保留名称")
        titles.add(title)
        version = rule.get("version")
        if type(version) is not int or not 0 <= version <= MAX_INT:
            fail(f"{file.name} 的 version 必须是整数")
        if not isinstance(rule.get("find_rule"), str) or not rule["find_rule"].strip():
            fail(f"{file.name} 缺少 find_rule")

        rid = f"{sid}/{file.stem}"
        path = f"rules/{sid}-{file.stem}.json"
        entry = {
            "id": rid, "sourceId": sid, "sourceName": repo["name"], "title": title,
            "author": text(rule.get("author"), f"{file.name} author", strict),
            "category": text(info.get("category"), f"{file.stem} category"),
            "note": text(info.get("note"), f"{file.stem} note"),
            "version": version, "path": path, "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        if info.get("changelog"):
            entry["changelog"] = text(info["changelog"], f"{file.stem} changelog", r"[<>\r￥]")

        last = previous.get(rid)
        if last:
            if version < last["version"]:
                fail(f"{file.name} 版本低于已发布的 v{last['version']}")
            if version == last["version"] and entry["sha256"] != last["sha256"]:
                fail(f"{file.name} 内容变了但版本号没变，请调高 version")
        rules.append(entry)
        writes[path] = data

    # 正文路径全部登记后再分配归档路径，避免 clock-v2 与 clock 的 v2 互相覆盖。
    retained = set(writes)
    for entry in rules:
        last = previous.get(entry["id"])
        if not last or any(last[k] != entry[k] for k in ("title", "author")):
            continue
        candidates = list(last.get("history", []))
        if entry["version"] > last["version"]:
            candidates.insert(0, last)
        for m in candidates[:MAX_HISTORY]:
            path = entry["path"][:-5] + f"-v{m['version']}.json"
            if path in retained or (m is last and path in owned):
                fail(f"归档与现有文件名冲突 {path}，请更换规则 ID")
            retained.add(path)
            body = load(DIST / m["path"])
            if (body.get("version") != m["version"] or
                    any(body.get(k) != entry[k] for k in ("title", "author"))):
                fail(f"历史版本与规则身份不符 {path}")
            if m is last:
                writes[path] = verify_file(m)
            entry.setdefault("history", []).append(dict(path=path, version=m["version"],
                                                         size=m["size"], sha256=m["sha256"]))

    if len(rules) > 500:
        fail("规则超过 500 条")
    changed = rules != old["rules"] or repo != old.get("repository")
    doc = {
        "schema": 2,
        "version": old["version"] + 1 if changed else old["version"],
        "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                     if changed else old.get("updatedAt"),
        "repository": repo,
        "rules": rules,
    }
    output = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if not 0 <= doc["version"] <= MAX_INT:
        fail("目录版本超出范围")
    if len(output) > 262144:
        fail("index.json 超过 256 KiB，请缩短简介或日志")

    publish(writes, [DIST / p for p in owned if p not in retained], output)
    print(f"完成：{len(rules)} 条规则，目录 v{doc['version']}" + ("" if changed else "（无变化）"))


if __name__ == "__main__":
    main()
