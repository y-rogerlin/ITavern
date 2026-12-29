"""Import review must distinguish trusted-capable regex from unavailable embedded JS."""
import unittest

from server.importers import _row_for_payload, normalize_character


class ImportScriptWarningsTests(unittest.TestCase):
    def payload(self):
        script = "A" * 4096
        card = {"spec": "chara_card_v3", "spec_version": "3.0", "data": {
            "name": "Synthetic Bundle Card", "description": "Test", "first_mes": "Hello",
            "extensions": {
                "regex_scripts": [{"scriptName": "Format", "findRegex": "/x/g", "replaceString": "y"}],
                "tavern_helper": [["scripts", [{"type": "script", "name": "DemoDB", "enabled": True, "content": script}], ["variables", {}]]],
            },
        }}
        return normalize_character(card, "png", "synthetic.png", "f1", "abc", "1 KB", card)

    def test_script_bundles_counted_without_copying_body(self):
        payload = self.payload()
        ch = payload["character"]
        self.assertEqual(ch["regexCount"], 1)
        self.assertEqual(ch["scriptBundles"], {"tavernHelper": 1, "tavernHelperEnabled": 1, "tavernHelperBytes": 4096})
        self.assertNotIn("DemoDB", str(ch["scriptBundles"]))

    def test_review_mapping_and_warning_are_honest(self):
        row = _row_for_payload(self.payload(), {"warnings": []}, "ST V3 · PNG", "synthetic.png")
        text = "\n".join(row["warnings"])
        self.assertIn("默认未受信", text)
        self.assertIn("可在「设置 → 功能开关 → 角色卡兼容」开启", text)
        self.assertIn("TavernHelper 脚本 1 个", text)
        self.assertIn("约 4 KB", text)
        self.assertIn("不可用", text)
        self.assertIn("不会执行", text)
        mapping = "\n".join(" | ".join(x) for x in row["mappingRows"])
        self.assertIn("默认未受信 · 可在设置授权", mapping)
        self.assertIn("仅保留 · 不执行", mapping)
        self.assertNotIn("暂不执行", mapping)

    def test_regex_only_card_gets_no_false_script_warning(self):
        card = {"spec": "chara_card_v3", "spec_version": "3.0", "data": {"name": "Regex only", "first_mes": "Hi", "extensions": {"regex_scripts": [{"scriptName": "Fmt", "findRegex": "a", "replaceString": "b"}]}}}
        normalized = normalize_character(card, "png", "x.png", "f2", "def", "1 KB", card)
        row = _row_for_payload(normalized, {"warnings": []}, "ST V3 · PNG", "x.png")
        text = "\n".join(row["warnings"])
        self.assertIn("默认未受信", text)
        self.assertNotIn("TavernHelper", text)


if __name__ == "__main__":
    unittest.main()
