"""在临时目录验证开发者构建工具。"""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build


class KitTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.src, self.dist = root / 'src', root / 'dist'
        self.src.mkdir()
        meta = root / 'meta.json'
        info = dict(category='测试', note='示例')
        meta.write_text(json.dumps(dict(name='测试', author='R', sourceId='demo',
                                        rules={'clock': info, 'clock-v1': info})), encoding='utf8')
        self.enterContext(patch.multiple(build, SRC=self.src, DIST=self.dist, META=meta))
        self.file = self.src / 'clock.json'
        self.archive = self.dist / 'rules/demo-clock-v1.json'
        self.write(1)
        build.main()

    def write(self, version, title='时钟', author='R'):
        self.file.write_text(json.dumps(dict(title=title, author=author, version=version,
                                             find_rule='js:setResult([])')), encoding='utf8')

    def snapshot(self):
        return {p: p.read_bytes() for p in self.dist.rglob('*') if p.is_file()}

    def rules(self):
        return json.loads((self.dist / 'index.json').read_bytes())['rules']

    def rejected(self, reason):
        before = self.snapshot()
        with self.assertRaisesRegex(SystemExit, reason):
            build.main()
        self.assertEqual(self.snapshot(), before)

    def test_retire_and_trim(self):
        for v in range(2, 13):
            self.write(v)
            build.main()
        self.assertEqual(len(self.rules()[0]['history']), 10)
        self.assertFalse(self.archive.exists())
        before = self.snapshot()
        build.main()
        self.assertEqual(self.snapshot(), before)
        self.file.unlink()
        build.main()
        self.assertEqual(self.rules(), [])
        self.assertEqual(list((self.dist / 'rules').iterdir()), [])

    def test_collision(self):
        self.write(2, '新时钟')
        self.file.rename(self.src / 'clock-v1.json')
        self.write(2)
        self.rejected('冲突')

    def test_reset_identity(self):
        for v, name, author in [(2, '时钟', 'R'), (3, '时钟', 'S'), (4, '日历', 'S')]:
            self.write(v, name, author)
            build.main()
            if v > 2:
                self.assertNotIn('history', self.rules()[0])
                self.assertEqual(len(list((self.dist / 'rules').iterdir())), 1)

    def test_archive_and_retirement_guard(self):
        self.write(2)
        build.main()
        self.archive.unlink()
        self.rejected('缺失')
        self.archive.write_bytes(b'changed')
        self.rejected('内容不一致')
        self.file.unlink()
        self.rejected('内容不一致')

    def test_unknown_file(self):
        self.archive.write_bytes(b'other')
        self.rejected('未受管理')

    def test_rollback(self):
        self.file.unlink()
        before = self.snapshot()
        replace = os.replace
        def fail_once(src, dst):
            if Path(dst).name == 'index.json' and Path(src).read_bytes() != before[Path(dst)]:
                raise PermissionError('模拟目录写入失败')
            replace(src, dst)
        with patch.object(build.os, 'replace', side_effect=fail_once):
            with self.assertRaises(PermissionError):
                build.main()
        self.assertEqual(self.snapshot(), before)


if __name__ == '__main__':
    unittest.main()
