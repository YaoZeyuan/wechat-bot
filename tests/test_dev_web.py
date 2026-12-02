import io
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

from server import __main__ as launcher


class DevWebCommandTests(unittest.TestCase):
    def test_uses_installed_pnpm_before_corepack_and_reuses_selected_command(self):
        for available, expected in [
            ({"pnpm", "corepack"}, ["pnpm"]),
            ({"corepack"}, ["corepack", "pnpm"]),
        ]:
            with self.subTest(available=available):
                def locate(name):
                    binary = Path(name).stem
                    return binary if binary in available else None

                with patch.object(launcher.shutil, "which", side_effect=locate), \
                     patch("pathlib.Path.is_dir", return_value=False), \
                     patch("sys.argv", ["dev-web", "--port", "8151"]), \
                     patch.object(launcher.subprocess, "run") as run:
                    run.return_value.returncode = 0
                    self.assertEqual(launcher.web_main(), 0)
                    install, start = run.call_args_list
                    self.assertEqual(install.args[0], [*expected, "install", "--frozen-lockfile"])
                    self.assertTrue(install.kwargs["check"])
                    self.assertEqual(start.args[0], [*expected, "run", "dev", "--strictPort", "--port", "8151"])
                    self.assertEqual(install.kwargs["cwd"], start.kwargs["cwd"])
                    self.assertEqual(start.kwargs["cwd"].name, "web")

    def test_reports_missing_launchers_without_starting_a_process(self):
        output = io.StringIO()
        with patch.object(launcher.shutil, "which", return_value=None), \
             patch("sys.argv", ["dev-web"]), patch.object(launcher.subprocess, "run") as run, \
             redirect_stderr(output), self.assertRaises(SystemExit) as error:
            launcher.web_main()
        self.assertEqual(error.exception.code, 1)
        self.assertIn("pnpm or Corepack", output.getvalue())
        run.assert_not_called()
