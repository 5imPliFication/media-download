# Media Downloader

A Chrome extension for saving images, video and audio from Instagram, Facebook and YouTube.
The toolbar button is greyed out on every other site, and the extension has no access to them.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Pin it to the toolbar. Open it with a click or **Alt+Shift+D**.

## Use

- Open it on a supported site. It lists the media on the page, video and audio first.
- Click rows to select, then **Download N**. Each row also has copy-link and download buttons.
- **Video**: play the video for a second first, so its file gets loaded and caught (rows marked "from network"). Then press the rescan button.
- **Instagram/Facebook**: these sites send a video's picture and sound as two files. Rows marked **video with sound** are joined into one MP4 for you, with no re-encoding and no quality loss. The toolbar badge shows `…` while it works. If joining fails, the badge shows `!` and you get the two files separately.
- **Titles**: videos show the post's author and caption, with a frame from the video. The extension notes this as you watch, so watch (or scroll past) a video before opening the popup. Joined files are named `author - caption.mp4`.
- **Save into a folder per site**: puts files in `Downloads/instagram.com/` etc.

## Limits

- **YouTube videos**: YouTube streams video in protected chunks, so the extension cannot save full YouTube videos. It can save thumbnails. Use a tool like `yt-dlp` for YouTube video.
- Media that only exists as a `blob:` URL can't be downloaded directly.

## Lightweight by design

- Nothing runs on sites other than Instagram, Facebook and YouTube.
- The network listener only wakes for Instagram/Facebook media files, not page or API traffic.
- The on-page helper reads each video's post at most twice, in idle time; while a video plays it does nothing.
- The page is only scanned when you open the popup. Previews load only for rows you scroll to.
- The hidden page that joins video and sound closes when its downloads finish.

## Add a site

Add the site to `SITES` in `background.js` and to `host_permissions` in `manifest.json`, along with its media CDN domain. Then click reload on `chrome://extensions`.
