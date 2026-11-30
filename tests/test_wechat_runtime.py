import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from server import wechat_runtime
from server.local_accounts import ReaderProfile


@unittest.skipUnless(wechat_runtime.os.name == "nt", "Windows resource query")
class WechatRuntimeTests(unittest.TestCase):
    def test_only_wechat_file_usage_marks_an_account_active(self):
        with tempfile.TemporaryDirectory() as folder:
            accounts = []
            for name in ("wxid_active", "wxid_cached"):
                root = Path(folder) / name / "db_storage"
                (root / "contact").mkdir(parents=True)
                (root / "contact" / "contact.db").touch()
                accounts.append(ReaderProfile(account=name, database_path=str(root)))
            active = wechat_runtime.UniqueProcess(101, wechat_runtime.FileTime(1, 2))
            unrelated = wechat_runtime.UniqueProcess(102, wechat_runtime.FileTime(1, 2))
            manager = Mock()
            manager.users.side_effect = [[active], [unrelated]]
            manager.is_wechat.side_effect = lambda process: process.pid == 101
            with patch.object(wechat_runtime, "RestartManager", return_value=manager):
                self.assertEqual(wechat_runtime.active_account_paths(accounts), {accounts[0].database_path})

    def test_recycled_pid_is_not_treated_as_the_same_wechat_process(self):
        manager = object.__new__(wechat_runtime.RestartManager)
        manager.kernel = SimpleNamespace(OpenProcess=Mock(return_value=123), CloseHandle=Mock())

        def image_name(handle, flags, name, length):
            name.value = r"C:\Apps\Weixin.exe"
            return 1

        def process_times(handle, created, ended, kernel, user):
            created._obj.low, created._obj.high = 9, 10
            return 1

        manager.kernel.QueryFullProcessImageNameW = image_name
        manager.kernel.GetProcessTimes = process_times
        self.assertFalse(manager.is_wechat(wechat_runtime.UniqueProcess(101, wechat_runtime.FileTime(1, 2))))
        manager.kernel.CloseHandle.assert_called_once_with(123)
