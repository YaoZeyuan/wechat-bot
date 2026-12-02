"""Example plugin that writes one local attachment and two operation entries."""

import json
import sys
from pathlib import Path


def main():
    request = json.load(sys.stdin)
    event = request["event"]
    if event["text"].strip() == "回执无操作":
        print(json.dumps({"operations": []}))
        return
    heading = request["settings"]["heading"]
    filename = "回执.txt"
    attachment = Path(request["output_directory"]) / filename
    attachment.write_text(f"{heading}\n群聊 ID：{event['group_id']}\n消息 ID：{event['message_id']}\n", encoding="utf-8")
    print(json.dumps({"operations": [{"type": "text", "text": f"{heading}已生成。"},
                                     {"type": "file", "path": filename}]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
