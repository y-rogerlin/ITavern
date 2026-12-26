#!/usr/bin/env python3
"""Seed a temporary normalized ITavern data dir with a large single conversation for benchmarks.

Usage: python tools/bench_seed.py --data-dir <tmp> --messages 50000
Never point --data-dir at real user data; the script refuses a non-empty database unless --force.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.database.repo import Repo, jdumps  # noqa: E402
from backend.database.connection import transaction  # noqa: E402

BASE = datetime(2026, 1, 1, 8, 0, tzinfo=timezone.utc)
CHAR_ID = "char-bench"
PRESET_ID = "preset-bench"
SESSION_ID = "conv-bench"

LONG_PARAS = [
    "雨从傍晚一直落到深夜。档案馆只亮着柜台的一盏铜灯，窗外的潮声一阵一阵漫过石阶，像有人在很远的地方低声翻着旧账。",
    "沈知微把那封泛黄的信推到你面前，指尖在邮戳上停了停。她的袖口沾着一点墨迹，像是刚从上个世纪的某个雨夜走出来。",
    "「雨停之前，你最好别打开那封信。」她说这话时没有看你，只望着柜台后的黑暗。铜灯的火苗轻轻晃了一下。",
    "旧港的钟楼在十一点整停过三分钟。值更簿上写着：雾灯与钟声同时熄灭，潮汐在午夜退去，码头的第三根缆桩上有一道新的刻痕。",
    "你听见楼上传来木地板被踩响的声音。不是风。风不会在同一个位置停留两次，也不会在停顿之后，继续向前走三步。",
]
CODE_SAMPLE = "```json\n{\n  \"harbor\": \"旧港\",\n  \"bell\": \"23:00\",\n  \"fog\": true,\n  \"tide\": \"midnight\"\n}\n```"
TABLE_SAMPLE = "| 时刻 | 事件 | 备注 |\n| --- | --- | --- |\n| 22:58 | 雾灯亮起 | 码头东侧 |\n| 23:00 | 钟声停止 | 持续三分钟 |\n| 00:00 | 潮汐退去 | 值更簿留白 |"


def assistant_text(seq: int) -> str:
    """Deterministic mix of short/long markdown so measured row heights vary."""
    mod = seq % 17
    head = f"第 {seq} 条回复 · "
    if mod in (3, 11):
        return head + "\n\n" + "\n\n".join(LONG_PARAS[(seq + i) % len(LONG_PARAS)] for i in range(2 + (seq % 3)))
    if mod == 5:
        return head + "一份值更簿摘录：\n\n" + CODE_SAMPLE
    if mod == 7:
        return head + "今晚的潮汐记录：\n\n" + TABLE_SAMPLE + "\n\n请核对第三行的时间。"
    if mod in (0, 8):
        return head + "```python\ndef tide(hour: int) -> str:\n    return \"退潮\" if hour >= 0 else \"涨潮\"\n```\n灯还亮着，你打算先看哪一页？"
    if mod == 13:
        return head + "雨声、钟声、翻页声叠在一起，你听见她说：\n\n> 有些信不是写给人看的，是写给时间看的。\n\n" + LONG_PARAS[seq % len(LONG_PARAS)]
    return head + LONG_PARAS[seq % len(LONG_PARAS)] + (" " + LONG_PARAS[(seq + 2) % len(LONG_PARAS)] if seq % 3 == 0 else "")


def user_text(seq: int) -> str:
    samples = [
        "我推开档案馆的门，铜铃轻轻响了一声。",
        "钟楼的钟为什么停在十一点？值更簿上还写了什么？",
        "那封信的邮戳是哪一年的？",
        "我把信翻到背面，看见一行被水渍晕开的字。",
        "楼上那个人是谁？你听，又有脚步声了。",
        "先别管钟楼了——帮我核对一下今晚的潮汐表。",
        "继续往下读，我想知道第三根缆桩上的刻痕。",
        "窗外的雾灯亮了几次？",
    ]
    return f"[{seq}] " + samples[seq % len(samples)]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--messages", type=int, default=50000)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--with-memory", action="store_true")
    args = ap.parse_args(argv)
    data_dir = Path(args.data_dir).resolve()
    db_path = data_dir / "lin-tavern.db"
    if db_path.exists() and not args.force:
        print(json.dumps({"ok": False, "error": f"database already exists at {db_path}; pass --force to rebuild"}, ensure_ascii=False))
        return 2
    if args.force:
        for suffix in ("", "-wal", "-shm"):
            p = Path(str(db_path) + suffix)
            if p.exists():
                p.unlink()
    repo = Repo(data_dir)
    repo.init()
    before = repo.stats()
    if before["messages"] > 0 and not args.force:
        print(json.dumps({"ok": False, "error": "target database is not empty"}, ensure_ascii=False))
        return 2

    char = repo.create_character({
        "id": CHAR_ID, "name": "沈知微 · 压力测试", "author": "ITavern 基准", "version": "v1.0",
        "description": "旧港档案馆的夜班管理员。她记得每一次潮汐，也记得每一封没有寄出的信。",
        "personality": "冷静、克制、寡言；回答问题前习惯先核对值更簿。",
        "scenario": "雨夜，旧港档案馆。铜灯只照亮柜台这一小块地方，楼上有脚步声。",
        "firstMes": "雨下大了，你来得正好。档案馆今晚只开这一盏灯。",
        "alternateGreetings": ["码头已经封了。你还要进来吗？"],
        "mesExample": "<START>\n{{user}}: 钟声为什么停了？\n{{char}}: 十一点整，三分钟。值更簿上只写了这么多。",
        "systemPrompt": "你是沈知微，旧港档案馆的夜班管理员。保持克制、简短的叙述口吻。",
        "postHistoryInstructions": "每次回复结尾只留一个悬而未决的小问题，不要替旅人行动。",
        "creatorNotes": "用于 5 万条消息虚拟列表与流式增量验收的合成角色。",
        "tags": ["基准", "长对话", "旧港"],
        "favorite": True,
    })
    prompts = [
        {"identifier": "main", "name": "主提示词", "role": "system", "rawRole": "system", "enabled": True, "position": "相对", "content": "你正在扮演 {{char}}。请以第二人称「你」称呼旅人 {{user}}，保持旧港雨夜的克制叙事风格。"},
        {"identifier": "charDescription", "name": "角色描述", "role": "system", "rawRole": "system", "enabled": True, "position": "相对", "marker": True, "special": True, "content": "{{char_description}}"},
        {"identifier": "worldInfoBefore", "name": "世界书 · 前", "role": "system", "rawRole": "system", "enabled": True, "position": "相对", "marker": True, "special": True, "content": "{{world_info_before}}"},
        {"identifier": "chatHistory", "name": "聊天历史", "role": "—", "rawRole": "system", "enabled": True, "position": "历史", "marker": True, "special": True, "content": ""},
        {"identifier": "worldInfoAfter", "name": "世界书 · 后", "role": "system", "rawRole": "system", "enabled": True, "position": "相对", "marker": True, "special": True, "content": "{{world_info_after}}"},
    ]
    preset = repo.create_preset({
        "id": PRESET_ID, "name": "旧港夜话 · 基准预设", "mode": "Chat Completion", "isDefault": True,
        "params": {"temperature": 0.7, "top_p": 0.9, "max_tokens": 512, "context": 8192, "frequency_penalty": 0, "presence_penalty": 0, "stream": True},
        "prompts": prompts,
    })
    repo.set_default_preset(PRESET_ID)
    book = repo.create_book({"name": "旧港档案馆 · 基准书", "scopeKey": "character", "linkedCharId": CHAR_ID, "entries": [
        {"title": "潮汐塔钟楼", "enabled": True, "strategy": "常驻", "keywords": ["钟楼", "钟声"], "content": "潮汐塔钟楼的钟声每晚十一点整会停三分钟。雾灯在同一时刻熄灭，随后潮汐开始退去。", "position": "角色定义前", "probability": 100, "order": 10},
        {"title": "值更簿规则", "enabled": True, "strategy": "关键词", "keywords": ["值更簿", "潮汐", "邮戳"], "content": "值更簿由夜班管理员用铜墨书写：每页只记时刻与事件，不写姓名；被水渍晕开的字迹可能属于另一封信。", "position": "角色定义后", "probability": 100, "order": 20},
        {"title": "第三根缆桩", "enabled": True, "strategy": "关键词", "keywords": ["缆桩", "刻痕", "码头"], "content": "码头的第三根缆桩上有一道新刻痕，形状像半个钟面。", "position": "角色定义后", "probability": 100, "order": 30},
    ]})
    if args.with_memory:
        repo.create_memory_source({"id": "src-bench", "name": "旧港值更簿 · 基准资料", "type": "笔记", "scopeKey": "global", "content": "值更簿记载：旧港钟楼在十一点停过三分钟。\n\n雾灯在十一点亮起，潮汐在午夜退去。\n\n邮戳显示这封信来自二十年前的雨夜。", "status": "已索引", "progress": 100})
    session = repo.create_session({"id": SESSION_ID, "charId": CHAR_ID, "title": "旧港雨夜 · 五万条长对话", "presetId": PRESET_ID, "pinned": True})
    n = max(0, args.messages)
    now = datetime.now().astimezone().isoformat(timespec="seconds")
    rows = []
    for seq in range(1, n + 1):
        role = "assistant" if seq % 2 == 1 else "user"
        text = assistant_text(seq) if role == "assistant" else user_text(seq)
        usage = None
        if role == "assistant" and seq > n - 8:
            usage = {"prompt_tokens": 1800 + (seq % 7) * 37, "completion_tokens": 96 + (seq % 5) * 11, "total_tokens": 1896 + (seq % 7) * 37 + (seq % 5) * 11, "prompt_tokens_details": {"cached_tokens": 1024 + (seq % 3) * 64}}
        stamp = (BASE + timedelta(seconds=seq * 30)).isoformat(timespec="seconds")
        rows.append((SESSION_ID, seq, f"m-{seq:06d}", role, jdumps([text]), 0, 1, jdumps(usage) if usage else None, 0, "{}", stamp, stamp))
    with repo.db() as conn:
        with transaction(conn):
            conn.executemany("INSERT INTO messages(session_id,sequence,id,role,candidates_json,active_swipe,included,usage_json,stopped,meta_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", rows)
            preview = (rows[-1][4] if rows else "")
            try:
                preview_text = json.loads(preview)[0]
            except Exception:
                preview_text = ""
            conn.execute("UPDATE sessions SET preview=?, updated_at=?, next_sequence=? WHERE id=?", (preview_text.replace("\n", " ")[:48], now, n + 1, SESSION_ID))
            conn.execute("UPDATE books SET linked_char_id=? WHERE id=?", (CHAR_ID, book["id"]))
            conn.execute("INSERT OR IGNORE INTO character_books(character_id,book_id) VALUES(?,?)", (CHAR_ID, book["id"]))
    stats = repo.stats()
    print(json.dumps({"ok": True, "dataDir": str(data_dir), "charId": CHAR_ID, "presetId": PRESET_ID, "sessionId": SESSION_ID, "requested": n, "stats": stats, "preset": preset["name"], "sessionTitle": session["title"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
