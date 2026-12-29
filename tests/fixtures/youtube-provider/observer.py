"""No sockets: replay minimal Innertube pages into the actual yt-dlp tab iterator."""
import importlib.util
import io
import socket
import sys
from contextlib import redirect_stderr
from yt_dlp import YoutubeDL
from yt_dlp.networking import Response
from yt_dlp.networking.exceptions import HTTPError
from yt_dlp.utils import ExtractorError


def no_network(*args, **kwargs):
    raise AssertionError('Unexpected real network access')


socket.socket.connect = no_network
socket.socket.connect_ex = no_network
socket.getaddrinfo = no_network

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

cli_ydl = YoutubeDL({'quiet': True, 'simulate': True, 'extract_flat': True,
                     'allowed_extractors': [r'youtube:tab(?:\+rec-observer)?']})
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
def with_outer_cursor(rows, playlist_id='PLsynthetic'):
    tab = initial(rows)
    sections = tab['content']['sectionListRenderer']['contents']
    sections[0]['itemSectionRenderer']['contents'][0]['playlistVideoListRenderer']['playlistId'] = playlist_id
    sections.append(continuation('outer'))
    return tab


# An unrelated section cursor must neither compete with nor extend the video list.
for more in (True, False):
    rows = [raw_video('aaaaaaaaaaa')]
    if more:
        rows.append(continuation('videos'))
        responses.append(append([raw_video('bbbbbbbbbbb')]))
    scoped_tab = with_outer_cursor(rows)
    videos = list(extractor()._entries(scoped_tab, 'PLsynthetic', {}, None, None))
    assert [x['id'] for x in videos] == (['aaaaaaaaaaa', 'bbbbbbbbbbb'] if more else ['aaaaaaaaaaa'])
    assert not responses and len(scoped_tab['content']['sectionListRenderer']['contents']) == 2

for ambiguous in [with_outer_cursor([continuation('one'), continuation('two')]),
                  with_outer_cursor([continuation('videos')], 'PLdifferent')]:
    try:
        list(extractor()._entries(ambiguous, 'PLsynthetic', {}, None, None))
    except ExtractorError:
        pass
    else:
        raise AssertionError('accepted ambiguous playlist cursors')


def notice(text):
    item = {'messageRenderer': {'text': {'simpleText': text}, 'trackingParams': 'synthetic'}}
    return {'content': {'sectionListRenderer': {'contents': [{'itemSectionRenderer': {'contents': [item]}}]}}}


assert list(extractor()._entries(notice('No videos in this playlist yet'), 'WL', {}, None, None)) == []
try:
    list(extractor()._entries(notice('No videos in this playlist yet; please retry'), 'WL', {}, None, None))
except ExtractorError:
    pass
else:
    raise AssertionError('unexpected notice accepted as an empty playlist')

index = {'content': {'richGridRenderer': {'contents': [
    {'richItemRenderer': {'content': {'lockupViewModel': {
        'contentType': 'LOCKUP_CONTENT_TYPE_PLAYLIST', 'contentId': 'PLsaved0000000000',
    }}}}, continuation('library-page-2'),
]}}}
responses.append(append([{'lockupViewModel': {
    'contentType': 'LOCKUP_CONTENT_TYPE_PLAYLIST', 'contentId': 'PLowned0000000000',
}}]))
assert [x['id'] for x in extractor()._entries(index, 'playlists', {}, None, None)] == ['PLsaved0000000000', 'PLowned0000000000']
# Route the actual account URLs through yt-dlp selection and extraction, but
# replace the webpage and Innertube data with fixture responses.
urls = {
    'https://www.youtube.com/feed/playlists': ('playlists', index),
    'https://www.youtube.com/playlist?list=WL': ('WL', initial([raw_video('aaaaaaaaaaa')])),
    'https://www.youtube.com/playlist?list=LL': ('LL', initial([raw_video('bbbbbbbbbbb')])),
}
base_tab._extract_webpage = lambda _self, url, *_args, **_kwargs: ('', {
    'contents': {'twoColumnBrowseResultsRenderer': {'tabs': [
        {'tabRenderer': {'selected': True, **urls[url][1]}},
    ]}},
    'responseContext': {'mainAppWebResponseContext': {'loggedOut': False}},
})
base_tab.extract_ytcfg = lambda *_args: {'LOGGED_IN': True}
for url, (expected_id, _) in urls.items():
    if expected_id == 'playlists':
        responses.append(append([{'lockupViewModel': {
            'contentType': 'LOCKUP_CONTENT_TYPE_PLAYLIST', 'contentId': 'PLowned0000000000',
        }}]))
    result = cli_ydl.sanitize_info(cli_ydl.extract_info(url, download=False))
    assert result['_type'] == 'playlist' and result['extractor_key'] == 'YoutubeTab'
    assert result['id'] == expected_id
    assert len(result['entries']) == result['playlist_count'] == (2 if expected_id == 'playlists' else 1)
    assert result.get('requested_entries') in (None, list(range(1, result['playlist_count'] + 1)))

responses.append({**append([]), 'responseContext': {'mainAppWebResponseContext': {'loggedOut': True}}})
try:
    list(extractor()._entries(tab, 'test', {}, None, None))
except ExtractorError as error:
    assert 'provider rejected account authentication' in str(error)
else:
    raise AssertionError('A signed-out terminal continuation was accepted')

for bad in [None, append([{'unknownRenderer': {}}]), append([continuation('next')])]:
    responses.append(bad)
    try:
        list(extractor()._entries(tab, 'test', {}, None, None))
    except ExtractorError:
        pass
    else:
        raise AssertionError('unconfirmed continuation was accepted')
