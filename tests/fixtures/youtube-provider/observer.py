"""No sockets: replay minimal Innertube pages into the actual yt-dlp tab iterator."""
import importlib.util
import io
import sys
from contextlib import redirect_stderr
from yt_dlp import YoutubeDL
from yt_dlp.networking import Response
from yt_dlp.networking.exceptions import HTTPError
from yt_dlp.utils import ExtractorError


status_code = 429
retry_after = '86400'


def reject(_self, _request):
    raise HTTPError(Response(io.BytesIO(), url='https://www.youtube.com/', status=status_code,
                             headers={'Retry-After': retry_after, 'Set-Cookie': 'SECRET'}))


YoutubeDL.urlopen = reject
spec = importlib.util.spec_from_file_location('observer', sys.argv[1])
module = importlib.util.module_from_spec(spec)
with redirect_stderr(io.StringIO()):
    spec.loader.exec_module(module)
for status_code, retry_after in [(429, '86400'), (503, 'Fri, 01 Jan 2027 15:00:00 GMT')]:
    with redirect_stderr(io.StringIO()) as stderr:
        try:
            YoutubeDL(auto_init=False).urlopen(None)
        except HTTPError:
            pass
        assert stderr.getvalue().strip() == f'REC-RETRY-AFTER: {retry_after}'

cli_ydl = YoutubeDL({'quiet': True, 'allowed_extractors': [r'youtube:tab(?:\+rec-observer)?']})
assert 'YoutubeTab' in cli_ydl._ies and isinstance(cli_ydl.get_info_extractor('YoutubeTab'), module.RecTabIE)
base_tab = module.RecTabIE.__wrapped__
responses = []


def next_page(*args, **kwargs):
    return responses.pop(0)


base_tab._extract_response = next_page
base_tab.generate_api_headers = lambda *args, **kwargs: {}


def continuation(token):
    return {'continuationItemRenderer': {'continuationEndpoint': {'continuationCommand': {'token': token}}}}


def raw_video(id, **fields):
    return {'playlistVideoRenderer': {'videoId': id, 'title': {'simpleText': 'Synthetic title'}, **fields}}


def initial(entries):
    return {'content': {'sectionListRenderer': {'contents': [{'itemSectionRenderer': {'contents': [
        {'playlistVideoListRenderer': {'contents': entries}}
    ]}}]}}}


def append(entries):
    return {'onResponseReceivedActions': [{'appendContinuationItemsAction': {'continuationItems': entries}}]}


tab = initial([raw_video('aaaaaaaaaaa', setVideoId='native-1'), continuation('next')])
responses.append(append([raw_video(None, title={'simpleText': '[Deleted video]'})]))
def extractor():
    return module.RecTabIE(YoutubeDL({'quiet': True}, auto_init=False))


entries = list(extractor()._entries(tab, 'test', {}, None, None))
assert len(entries) == 2 and entries[0]['set_video_id'] == 'native-1'
assert entries[1].get('id') is None and entries[1]['availability'] == 'unavailable'
assert list(extractor()._entries(initial([]), 'test', {}, None, None)) == []
index = {'content': {'richGridRenderer': {'contents': [
    {'richItemRenderer': {'content': {'lockupViewModel': {
        'contentType': 'LOCKUP_CONTENT_TYPE_PLAYLIST', 'contentId': 'PLsaved0000000000',
    }}}}, continuation('library-page-2'),
]}}}
responses.append(append([{'lockupViewModel': {
    'contentType': 'LOCKUP_CONTENT_TYPE_PLAYLIST', 'contentId': 'PLowned0000000000',
}}]))
assert [x['id'] for x in extractor()._entries(index, 'playlists', {}, None, None)] == ['PLsaved0000000000', 'PLowned0000000000']
for bad in [None, append([{'unknownRenderer': {}}]), append([continuation('next')])]:
    responses.append(bad)
    try:
        list(extractor()._entries(tab, 'test', {}, None, None))
    except ExtractorError:
        pass
    else:
        raise AssertionError('unconfirmed continuation was accepted')
