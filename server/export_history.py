"""Export group text using the selected local account or an offline database copy."""

import argparse
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

from .ciphertalk import SourceError
from .database_keys import find_key_manifest
from .reader import history_source, initialize_local_keys, load_profile, profile_path
from .sqlcipher_reader import SqlCipherReader


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, help="Offline account or db_storage directory")
    parser.add_argument("--account", help="Account ID for --snapshot; otherwise use the Web-selected account")
    parser.add_argument("--group", required=True, help="Exact group name or ID")
    parser.add_argument("--output", type=Path, required=True, help="Destination JSON Lines file")
    args = parser.parse_args()
    if bool(args.snapshot) != bool(args.account):
        parser.error("--snapshot 和 --account 需要同时指定；不指定时使用已选择的本地账号")
    if args.output.exists():
        parser.exit(1, "输出文件已存在，请选择其他文件名。\n")
    temporary = None
    try:
        if not args.snapshot:
            initialize_local_keys()
            source = history_source()
        else:
            snapshot = args.snapshot.resolve(strict=True)
            manifest = find_key_manifest(profile_path.parent, args.account)
            if manifest:
                source = SqlCipherReader.from_key_manifest(snapshot, args.account, manifest)
            else:
                profile = load_profile()
                if not profile or profile.account != args.account or not profile.database_key.get_secret_value():
                    raise SourceError("未找到此账号的逐库密钥清单，请先在「微信初始化」页读取，或导入已有清单")
                source = SqlCipherReader(snapshot, profile.database_key.get_secret_value(), args.account)
        groups = source.sessions(q=args.group, limit=500)["items"]
        matches = [group for group in groups if args.group in (group["sessionId"], group["displayName"])]
        if len(matches) != 1:
            parser.exit(1, "未找到唯一匹配的群，请使用群 ID。\n")
        group_id = matches[0]["sessionId"]
        count = 0
        offset = 0
        with NamedTemporaryFile(
            dir=args.output.parent, mode="w", encoding="utf-8", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            while rows := source.messages(group_id, offset=offset, limit=250)["items"]:
                for row in rows:
                    if row["kind"] == "text":
                        stream.write(json.dumps(row, ensure_ascii=False) + "\n")
                        count += 1
                offset += len(rows)
        if not count:
            parser.exit(1, "未找到该群的文本消息。\n")
        temporary.rename(args.output)
        print(f"已导出 {count} 条文本消息")
    except (OSError, SourceError) as exc:
        parser.exit(1, f"导出失败：{exc}\n")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
