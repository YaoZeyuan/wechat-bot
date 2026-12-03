"""Synthetic regressions for bounded export writes and progress persistence."""

import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from server import workspace_exports as exports


class ExportWritePerformanceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.progress = []
        self.total = []
        self.closed = False
        self.clock = 0.0

    def source(self, size):
        def rows(session, *, start_seconds, end_seconds, batch_size, on_total, open_database=None):
            self.assertEqual(batch_size, 100_000)
            on_total(size)
            try:
                for index in range(size):
                    yield {"messageId": str(index), "index": index, "timestampMs": 1_743_091_200_000 + index * 1_000}
            finally:
                self.closed = True

        return SimpleNamespace(account="fixture-export", iter_messages_in_range=rows)

    def run_export(self, size, *, format="txt", record=None, formatter=None):
        def progress(count, missing):
            self.progress.append((count, missing, self.clock))

        with patch.object(exports, "monotonic", side_effect=lambda: self.clock), \
                patch.object(exports, "transcript_message_lines",
                             side_effect=formatter or (lambda row: [f"消息 {row['index']}"])):
            return exports.write_chat_export(
                self.source(size), SimpleNamespace(session_id="fixture@chatroom", format=format),
                (None, 1, "合成数据"), self.folder, title="性能回归", local_data=self.folder,
                on_total=self.total.append, notify=progress, check_account=lambda: None,
                record=record, image_keys=lambda _: {},
            )

    def test_fast_export_batches_writes_and_avoids_progress_transaction_per_25_rows(self):
        writes = []
        recorded = []
        actual_open = Path.open

        @contextmanager
        def observe_open(path, mode="r", *args, **kwargs):
            with actual_open(path, mode, *args, **kwargs) as stream:
                if path.name == ".body" and mode == "w":
                    def write(value):
                        writes.append(len(value))
                        return stream.write(value)
                    yield SimpleNamespace(write=write)
                else:
                    yield stream

        with patch.object(Path, "open", observe_open):
            result = self.run_export(10_001, record=lambda phase, value: recorded.append((phase, value)))

        text = (self.folder / "chat.txt").read_text(encoding="utf-8")
        self.assertEqual(text.split("\n\n", 2)[2], "".join(f"消息 {index}\n" for index in range(10_001)))
        self.assertEqual(result, ("chat.txt", 10_001, 0))
        self.assertEqual(self.total, [10_001])
        self.assertTrue(self.closed)
        self.assertLessEqual(len(writes), 11)
        self.assertLessEqual(len(self.progress), 2)
        self.assertGreater(self.progress[0][0], 0)
        self.assertLess(self.progress[0][0], 10_001)
        self.assertEqual(self.progress[-1][:2], (10_001, 0))
        self.assertEqual([len(rows) for phase, rows in recorded if phase == "rows"], [10_000, 1])
        batches = [value for phase, value in recorded if phase == "batch"]
        self.assertEqual([batch["written"] for batch in batches], [10_000, 10_001])
        for batch in batches:
            self.assertTrue(all(batch[key] >= 0 for key in (
                "read_and_decode_ms", "media_metadata_ms", "media_files_ms", "render_and_write_ms", "data_log_ms",
            )))

    def test_long_message_flushes_bounded_buffer_without_changing_text_order(self):
        limit = exports.EXPORT_TEXT_BUFFER_CHAR_LIMIT
        fragments = ["前" * (limit - 1), "中间", "长" * (limit + 3), "结尾"]
        writes = []
        actual_open = Path.open

        @contextmanager
        def observe_open(path, mode="r", *args, **kwargs):
            with actual_open(path, mode, *args, **kwargs) as stream:
                if path.name == ".body" and mode == "w":
                    def write(value):
                        writes.append(value)
                        return stream.write(value)
                    yield SimpleNamespace(write=write)
                else:
                    yield stream

        with patch.object(Path, "open", observe_open):
            self.run_export(len(fragments), formatter=lambda row: [fragments[row["index"]]])

        expected = "".join(fragment + "\n" for fragment in fragments)
        self.assertEqual("".join(writes), expected)
        # Large individual messages bypass aggregation; adjacent text never
        # turns a bounded chunk into an unbounded multi-message allocation.
        self.assertTrue(all(len(value) <= limit or value == fragments[2] + "\n" for value in writes))
        self.assertEqual((self.folder / "chat.txt").read_text(encoding="utf-8").split("\n\n", 2)[2], expected)

    def test_slow_batch_reports_intermediate_progress_at_time_intervals(self):
        def formatter(row):
            self.clock += 0.1
            return [f"消息 {row['index']}"]

        self.run_export(53, formatter=formatter)
        self.assertGreater(len(self.progress), 2)
        self.assertLess(self.progress[0][0], 53)
        self.assertEqual(self.progress[-1][:2], (53, 0))
        for prior, current in zip(self.progress[:-2], self.progress[1:-1]):
            self.assertGreaterEqual(current[2] - prior[2], exports.EXPORT_PROGRESS_INTERVAL_SECONDS)

    def test_media_logs_are_batched_without_losing_success_or_failure_details(self):
        recorded = []

        def media(source, session, row, folder, **kwargs):
            if row["index"] % 2:
                return None, 0, "合成缺失图片"
            return f"resource/img/{row['index']}.png", 7, "image"

        def render(stream, row, media, **kwargs):
            stream.write(f"<p>{row['index']}</p>\n")

        with patch.object(exports, "export_local_media", side_effect=media), \
                patch.object(exports, "_render_html_row", side_effect=render):
            result = self.run_export(2_003, format="html", record=lambda phase, values: recorded.append((phase, values)))

        self.assertEqual(result, ("index.html", 2_003, 1_001))
        successes = [item for phase, values in recorded if phase == "media" for item in values]
        failures = [item for phase, values in recorded if phase == "media_missing" for item in values]
        self.assertEqual([item["message_id"] for item in successes], [str(index) for index in range(0, 2_003, 2)])
        self.assertEqual([item["message_id"] for item in failures], [str(index) for index in range(1, 2_003, 2)])
        self.assertTrue(all(item["bytes"] == 7 for item in successes))
        self.assertTrue(all(item["reason"] == "合成缺失图片" for item in failures))
        self.assertLessEqual(len(recorded), 9)
        self.assertEqual(self.progress[-1][:2], (2_003, 1_001))


if __name__ == "__main__":
    unittest.main()
