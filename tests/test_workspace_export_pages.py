import json
import tempfile
import unittest
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from server.workspace_export_pages import PAGE_NAME_RE, OfflineHtmlPages, inert_json


BEIJING = timezone(timedelta(hours=8))
DECEMBER = datetime(2026, 12, 3, 23, 30, tzinfo=BEIJING)
JANUARY = datetime(2027, 1, 1, tzinfo=BEIJING)


def render_row(stamp, text):
    def render(previous):
        day = stamp.date()
        marker = f'<p id="day-{day}"></p>' if previous is None or previous.date() != day else ''
        return f'{marker}<article>{text}</article>'
    return render


class OfflineHtmlPagesTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)

    def exporter(self, **options):
        def write_page(stream, *, title, scope, page, rows, days, previous, following, directory):
            row_array = '[' + ','.join(rows) + ']'
            stream.write(inert_json(dict(title=title, scope=scope, page=asdict(page), days=days,
                                         previous=previous, following=following, directory=directory,
                                         row_bytes=len(row_array.encode('utf-8')), rows=json.loads(row_array))))

        def write_catalog(stream, *, title, scope, pages, days, count):
            stream.write(inert_json(dict(title=title, scope=scope, pages=list(map(asdict, pages)),
                                         days=days, count=count)))

        return OfflineHtmlPages(self.folder, title='群聊', scope='全部', write_page=write_page,
                                write_catalog=write_catalog, **options)

    def read(self, name):
        return json.loads((self.folder / name).read_text(encoding='utf-8'))

    def test_embedded_json_cannot_terminate_its_inert_script(self):
        original = '</sCrIpT><script>"<&测试😀\u2028\u2029"</script>'
        encoded = inert_json(original)
        for character in '<>&\u2028\u2029':
            self.assertNotIn(character, encoded)
        self.assertEqual(json.loads(encoded), original)
        self.assertIn('测试😀', encoded)

    def test_empty_export_keeps_a_standalone_index(self):
        self.assertEqual(self.exporter().finish(), 'index.html')
        index = self.read('index.html')
        self.assertEqual(index['page']['count'], 0)
        self.assertIsNone(index['page']['first_day'])
        self.assertIsNone(index['directory'])
        self.assertEqual(index['rows'], [])

    def test_many_small_rows_stay_on_one_page_and_other_days_get_offsets(self):
        export = self.exporter()
        for index in range(2_100):
            stamp = DECEMBER + timedelta(minutes=index // 1_000 * 40)
            export.append(stamp, render_row(stamp, '消息'))
        self.assertEqual(export.finish(), 'index.html')
        self.assertEqual([file.name for file in self.folder.iterdir()], ['index.html'])
        index = self.read('index.html')
        self.assertEqual(index['page']['count'], 2_100)
        self.assertEqual(index['days'], [['2026-12-03', 0], ['2026-12-04', 1_000]])
        self.assertIsNone(index['directory'])

    def test_utf8_limit_and_month_boundary_create_navigable_pages(self):
        render = render_row(DECEMBER, '中📝' * 20)
        first, next_row = map(inert_json, (render(None), render(DECEMBER)))
        byte_limit = len((f'[{first},{next_row}]').encode('utf-8'))
        export = self.exporter(byte_limit=byte_limit)
        for _ in range(3):
            export.append(DECEMBER, render)
        export.append(JANUARY, render_row(JANUARY, '新月份'))
        self.assertEqual(export.finish(), 'index.html')

        names = ['chat-2026-12-001.html', 'chat-2026-12-002.html', 'chat-2027-01-001.html']
        catalog = self.read('index.html')
        self.assertEqual(catalog['count'], 4)
        self.assertEqual([page['name'] for page in catalog['pages']], names)
        self.assertEqual([page['count'] for page in catalog['pages']], [2, 1, 1])
        self.assertEqual(catalog['days'], [['2026-12-03', names[0]], ['2027-01-01', names[2]]])
        for index, name in enumerate(names):
            self.assertIsNotNone(PAGE_NAME_RE.fullmatch(name))
            page = self.read(name)
            self.assertLessEqual(page['row_bytes'], byte_limit)
            self.assertEqual(page['previous'], names[index - 1] if index else None)
            self.assertEqual(page['following'], names[index + 1] if index + 1 < len(names) else None)
            self.assertEqual(page['directory'], 'index.html')
            self.assertIn(f'id="day-{page["days"][0][0]}"', page['rows'][0])
        self.assertEqual(self.read(names[0])['row_bytes'], byte_limit)

    def test_a_single_oversized_message_is_isolated_without_losing_text(self):
        export = self.exporter(byte_limit=240)
        large = '编' * 500
        for text in ('前一条', large, '后一条'):
            export.append(DECEMBER, render_row(DECEMBER, text))
        export.finish()
        pages = self.read('index.html')['pages']
        self.assertEqual([page['count'] for page in pages], [1, 1, 1])
        self.assertEqual(self.read(pages[1]['name'])['rows'], [render_row(DECEMBER, large)(None)])


if __name__ == '__main__':
    unittest.main()
