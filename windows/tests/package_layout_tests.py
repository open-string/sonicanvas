"""Verify lossless package merging and fail-closed handling of runtime conflicts."""
from pathlib import Path
import hashlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from package_layout import merge_runtime, remove_api_docs


class PackageLayoutTests(unittest.TestCase):
    def test_shared_runtime_preserves_all_bytes_and_resources(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory)/'midi', Path(directory)/'app'
            source.mkdir();target.mkdir()
            (source/'coreclr.dll').write_bytes(b'identical runtime')
            (target/'coreclr.dll').write_bytes(b'identical runtime')
            (source/'midi.dll').write_bytes(b'separate MIDI process')
            (source/'zh-Hans').mkdir();(source/'zh-Hans'/'localization.dll').write_bytes(b'language resource')
            original = {p.relative_to(source): p.read_bytes() for p in source.rglob('*') if p.is_file()}
            result = merge_runtime(source, target)
            self.assertEqual(result['sharedFileCount'], 1)
            self.assertEqual(result['bytesSaved'], len(b'identical runtime'))
            self.assertEqual(result['sharedFiles'][0]['sha256'], hashlib.sha256(b'identical runtime').hexdigest())
            for name, content in original.items():
                self.assertEqual((target/name).read_bytes(), content)
                self.assertEqual((source/name).read_bytes(), content)

    def test_conflicting_runtime_fails_before_any_file_is_copied(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory)/'midi', Path(directory)/'app'
            source.mkdir();target.mkdir()
            (source/'a-new.dll').write_bytes(b'must not be copied')
            (source/'z-runtime.dll').write_bytes(b'new version')
            (target/'z-runtime.dll').write_bytes(b'original version')
            with self.assertRaisesRegex(ValueError, 'Conflicting publish member'):
                merge_runtime(source, target)
            self.assertFalse((target/'a-new.dll').exists())
            self.assertEqual((target/'z-runtime.dll').read_bytes(), b'original version')

    def test_only_exact_api_documentation_allowlist_is_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            for name in ('Microsoft.Web.WebView2.Core.xml', 'Microsoft.Web.WebView2.WinForms.xml', 'runtime.xml', 'LICENSE.txt'):
                (folder/name).write_text('contents')
            self.assertEqual(len(remove_api_docs(folder)), 2)
            self.assertEqual((folder/'runtime.xml').read_text(), 'contents')
            self.assertEqual((folder/'LICENSE.txt').read_text(), 'contents')


if __name__ == '__main__':
    unittest.main()
