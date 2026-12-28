export const a = 'aaaaaaaaaaa';
export const b = 'bbbbbbbbbbb';
export const sentinel = 'REC-SYNTHETIC-COOKIE';
export const jar = (value = sentinel, expires = 0) => '# Netscape HTTP Cookie File\n'
  + `.youtube.com\tTRUE\t/\tTRUE\t${expires}\tSAPISID\t${value}\n`
  + `.youtube.com\tTRUE\t/\tTRUE\t${expires}\tLOGIN_INFO\t${value}-login\n`;
export const saved = 'PLsaved0000000000';
export const empty = 'PLprivateEmpty000';
export const art = 'A'.repeat(36);
export const lists = {
  playlists: [{ id: saved }, { id: 'WL' }, { id: empty }, { id: saved }, { id: 'LL' }],
  [saved]: [
    { id: a, title: ' First\u0000\n video ', channel: 'Channel', duration: 2.25, upload_date: '20240229',
      thumbnail: `https://yt3.ggpht.com/${art}=s160`, availability: 'public', set_video_id: 'unique-1' },
    { title: '[Deleted video]' },
    { id: b, title: '[Private video]' },
    { id: a, title: 'Repeat', thumbnail: 'https://i.ytimg.com/vi/aaaaaaaaaaa/default.jpg?signature=sentinel' },
    { id: a, title: 'Another repeat' },
  ],
  [empty]: [],
  WL: [{ id: a }],
  LL: [],
};
export function playlist(id, entries = lists[id]) {
  return { _type: 'playlist', extractor_key: 'YoutubeTab', id, title: id, playlist_count: entries.length, entries };
}
export function format(id, height, options = {}) {
  return { format_id: id, height, width: height === 720 ? 1280 : undefined, ext: 'mp4', protocol: 'https',
    url: `https://rr1---synthetic.googlevideo.com/videoplayback?id=${id}&sig=private`,
    vcodec: 'avc1.42c01f', acodec: 'mp4a.40.2', ...options };
}
export const audio = format('audio', undefined, { ext: 'm4a', vcodec: 'none' });
