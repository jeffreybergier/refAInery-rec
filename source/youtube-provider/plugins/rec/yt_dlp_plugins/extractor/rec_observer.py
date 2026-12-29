"""REC's only yt-dlp plug-in. Observe read-only requests without dumping traffic."""
import re
import sys
from datetime import timezone
from email.utils import parsedate_to_datetime
from functools import wraps

from yt_dlp import YoutubeDL
from yt_dlp.extractor.youtube import YoutubeTabIE
from yt_dlp.networking.exceptions import HTTPError
from yt_dlp.utils import ExtractorError, traverse_obj


@wraps(YoutubeDL.urlopen)
def observe_request(self, request):
    if getattr(self, '_rec_throttled', False):
        raise ExtractorError('REC: provider is throttled', expected=True)
    try:
        return observe_request.__wrapped__(self, request)
    except HTTPError as error:
        if error.status in (429, 503):
            value = str(error.response.headers.get('Retry-After', '')).strip()[:128]
            if not re.fullmatch(r'[0-9]{1,18}', value):
                try:
                    date = parsedate_to_datetime(value)
                    value = date.astimezone(timezone.utc).strftime('%a, %d %b %Y %H:%M:%S GMT') if date.tzinfo else ''
                except (TypeError, ValueError, OverflowError):
                    value = ''
            if value or error.status == 429:
                self._rec_throttled = True
                print(f'REC-RETRY-AFTER: {value or "unknown"}', file=sys.stderr, flush=True)
        raise


# Bound continuation parsing to structures understood by this yt-dlp adapter.
# Do not treat an unknown terminal renderer, an inline mix, or a missed cursor
# as evidence that an authenticated collection is empty or complete.
COLLECTIONS = {
    'sectionListRenderer': 'contents', 'richGridRenderer': 'contents',
    'itemSectionRenderer': 'contents', 'playlistVideoListRenderer': 'contents',
    'gridRenderer': 'items', 'sectionListContinuation': 'contents',
    'playlistVideoListContinuation': 'contents', 'gridContinuation': 'items',
}
LEAVES = {'playlistVideoRenderer', 'playlistPanelVideoRenderer', 'gridPlaylistRenderer', 'playlistRenderer', 'lockupViewModel'}
EMPTY_NOTICE = re.compile(r'(?:no (?:videos|playlists)(?: yet)?|no videos in this playlist yet|this playlist has no videos|you have no playlists)[.!]?', re.I)
CURSORS = {'continuationItemRenderer', 'continuationItemViewModel'}


def unconfirmed():
    return ExtractorError('REC: unconfirmed playlist continuation', expected=True)


def require_account(data, config=None):
    if (traverse_obj(data, ('responseContext', 'mainAppWebResponseContext', 'loggedOut')) is True
            or traverse_obj(config, 'LOGGED_IN') is False):
        raise ExtractorError('REC: provider rejected account authentication', expected=True)


class RecTabIE(YoutubeTabIE, plugin_name='rec-observer'):
    def _page_evidence(self, renderer):
        tokens = set()
        rows = 0

        def walk(node, depth=0):
            nonlocal rows
            if not isinstance(node, dict) or not node or depth > 20:
                raise unconfirmed()
            for key, payload in node.items():
                if key in COLLECTIONS:
                    items = payload.get(COLLECTIONS[key]) if isinstance(payload, dict) else None
                    if not isinstance(items, list):
                        raise unconfirmed()
                    if 'continuations' in payload:
                        query = self._extract_next_continuation_data(payload)
                        if not query or not query.get('continuation'):
                            raise unconfirmed()
                        tokens.add(query['continuation'])
                    for item in items:
                        walk(item, depth + 1)
                elif key == 'richItemRenderer':
                    walk(payload.get('content') if isinstance(payload, dict) else None, depth + 1)
                elif key in CURSORS:
                    query = self._extract_continuation({'contents': [node]})
                    if not query or not query.get('continuation'):
                        raise unconfirmed()
                    tokens.add(query['continuation'])
                elif key in LEAVES:
                    rows += 1
                elif key != 'messageRenderer' or not EMPTY_NOTICE.fullmatch(self._get_text(payload, 'text') or ''):
                    raise unconfirmed()

        walk(renderer)
        if len(tokens) > 1:
            raise unconfirmed()
        return tokens, rows

    def _entries(self, tab, item_id, *args, **kwargs):
        content = tab.get('content', {})
        # A playlist can have a second cursor for the surrounding page. Scope
        # both the evidence walk and yt-dlp's fallback pagination to the named
        # video list only. Never discard a cursor inside that list or a feed.
        section = content.get('sectionListRenderer')
        sections = section.get('contents') if isinstance(section, dict) else None
        if (isinstance(sections, list) and len(sections) == 2 and isinstance(sections[1], dict)
                and sections[1].keys() == {'continuationItemRenderer'}
                and isinstance(sections[0], dict) and sections[0].keys() == {'itemSectionRenderer'}):
            items = traverse_obj(sections[0], ('itemSectionRenderer', 'contents', {list}))
            if (items and len(items) == 1 and isinstance(items[0], dict)
                    and items[0].keys() == {'playlistVideoListRenderer'}):
                playlist_id = traverse_obj(items[0], ('playlistVideoListRenderer', 'playlistId', {str}))
                if not playlist_id or playlist_id != item_id:
                    raise unconfirmed()
                content = {**content, 'sectionListRenderer': {**section, 'contents': sections[:1]}}
                tab = {**tab, 'content': content}
        initial = {key: content[key] for key in ('sectionListRenderer', 'richGridRenderer') if key in content}
        if len(initial) != 1:
            raise unconfirmed()
        self._rec_cursors, self._rec_rows = self._page_evidence(initial)
        self._rec_seen = set()
        count = 0
        try:
            for item in super()._entries(tab, item_id, *args, **kwargs):
                count += 1
                yield item
            if self._rec_cursors or count != self._rec_rows:
                raise unconfirmed()
            print('REC-CATALOG-COMPLETE: 1', file=sys.stderr, flush=True)
        finally:
            self._rec_cursors = None

    def _extract_data(self, *args, **kwargs):
        data, config = super()._extract_data(*args, **kwargs)
        require_account(data, config)
        return data, config

    def _extract_response(self, item_id, query, *args, **kwargs):
        token = query.get('continuation') if isinstance(query, dict) else None
        pending = getattr(self, '_rec_cursors', None)
        if token and pending is not None:
            if token not in pending or token in self._rec_seen or len(self._rec_seen) >= 4096:
                raise unconfirmed()
            self._rec_seen.add(token)
        response = super()._extract_response(item_id, query, *args, **kwargs)
        require_account(response)
        if not token or pending is None:
            return response
        if not isinstance(response, dict):
            raise unconfirmed()
        pages = []
        for name in ('onResponseReceivedActions', 'onResponseReceivedEndpoints'):
            for action in response.get(name, []):
                if 'appendContinuationItemsAction' in action:
                    items = action['appendContinuationItemsAction'].get('continuationItems')
                    if not isinstance(items, list):
                        raise unconfirmed()
                    pages.append({'sectionListRenderer': {'contents': items}})
        if 'continuationContents' in response:
            pages.append(response['continuationContents'])
        if len(pages) != 1 or not pages[0]:
            raise unconfirmed()
        self._rec_cursors, rows = self._page_evidence(pages[0])
        self._rec_rows += rows
        if self._rec_cursors & self._rec_seen:
            raise unconfirmed()
        return response

    def _extract_inline_playlist(self, *args, **kwargs):
        raise unconfirmed()

    def _playlist_entries(self, renderer):
        for node in renderer['contents']:
            for key in ('playlistVideoRenderer', 'playlistPanelVideoRenderer'):
                item = node.get(key) if isinstance(node, dict) else None
                if not isinstance(item, dict):
                    continue
                if item.get('videoId'):
                    entry = self._extract_video(item)
                else:
                    # A flat URL-result with no video ID is inert under
                    # --flat-playlist; this URL is never passed to a downloader.
                    entry = self.url_result('https://www.youtube.com/', video_title=self._get_text(item, 'title'))
                    entry['availability'] = 'unavailable'
                if isinstance(item.get('setVideoId'), str):
                    entry['set_video_id'] = item['setVideoId']
                yield entry
                break


YoutubeDL.urlopen = observe_request
print('REC-OBSERVER: 1', file=sys.stderr, flush=True)
