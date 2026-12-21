import keyring
from keyring.backend import KeyringBackend
from ie_uploader.settings import Settings


class MemKeyring(KeyringBackend):
    priority = 1
    def __init__(self):
        self.d = {}
    def get_password(self, s, u):
        return self.d.get((s, u))
    def set_password(self, s, u, p):
        self.d[(s, u)] = p
    def delete_password(self, s, u):
        self.d.pop((s, u), None)


def test_roundtrip(tmp_path):
    keyring.set_keyring(MemKeyring())
    s = Settings(tmp_path)
    s.save(code="AAAAA-BBBBB-CCCCC-DDDDD", uploader="เอ", position="bottom-right", opacity=80)
    t = Settings(tmp_path)
    assert (t.code, t.uploader, t.position, t.opacity) == ("AAAAA-BBBBB-CCCCC-DDDDD", "เอ", "bottom-right", 80)
    assert "AAAAA" not in (tmp_path / "settings.json").read_text(encoding="utf-8")


def test_defaults(tmp_path):
    keyring.set_keyring(MemKeyring())
    s = Settings(tmp_path)
    assert (s.code, s.uploader, s.position, s.opacity) == ("", "", "top-left", 100)


def test_corrupt_values_fall_back_to_defaults(tmp_path):
    keyring.set_keyring(MemKeyring())
    (tmp_path / "settings.json").write_text('{"opacity": "abc", "position": 5, "uploader": 7}', encoding="utf-8")
    s = Settings(tmp_path)
    assert (s.uploader, s.position, s.opacity) == ("", "top-left", 100)


def test_opacity_clamped_and_position_validated(tmp_path):
    keyring.set_keyring(MemKeyring())
    (tmp_path / "settings.json").write_text('{"opacity": 3, "position": "nowhere"}', encoding="utf-8")
    s = Settings(tmp_path)
    assert (s.position, s.opacity) == ("top-left", 10)
    (tmp_path / "settings.json").write_text('{"opacity": 500}', encoding="utf-8")
    assert Settings(tmp_path).opacity == 100
    (tmp_path / "settings.json").write_text('[1, 2]', encoding="utf-8")
    assert Settings(tmp_path).opacity == 100


def test_recent_events_stored_in_keyring_and_deduplicated(tmp_path):
    keyring.set_keyring(MemKeyring())
    s = Settings(tmp_path)
    id1 = s.add_recent("งานชอล์กเกมส์", "AAAAA-BBBBB-CCCCC-DDDDD")
    id2 = s.add_recent("ฟุตบอล", "share:9H8WTJ2kXnGdb2G")
    s.add_recent("งานชอล์กเกมส์ (ล่าสุด)", "AAAAA-BBBBB-CCCCC-DDDDD")  # moves to top without duplicating
    reloaded = Settings(tmp_path)
    assert [e["id"] for e in reloaded.recent_events] == [id1, id2]
    assert reloaded.recent_events[0]["label"] == "งานชอล์กเกมส์ (ล่าสุด)"
    assert reloaded.get_recent_code(id1) == "AAAAA-BBBBB-CCCCC-DDDDD"
    assert reloaded.get_recent_code(id2) == "share:9H8WTJ2kXnGdb2G"
    raw_json = (tmp_path / "settings.json").read_text(encoding="utf-8")
    assert "AAAAA-BBBBB" not in raw_json and "9H8WTJ2kXnGdb2G" not in raw_json


def test_offline_logo_cache_and_bundled_fallback(tmp_path):
    keyring.set_keyring(MemKeyring())
    s = Settings(tmp_path)
    bundled = s.load_offline_logo()
    assert bundled is not None and bundled.startswith(b"\x89PNG\r\n\x1a\n")
    s.save_logo_cache(b"\x89PNG-cached")
    assert s.load_offline_logo() == b"\x89PNG-cached"
