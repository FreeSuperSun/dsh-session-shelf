# Session Shelf

[简体中文](README.md)

Keep conversations from multiple DeepSeek Harness workspaces in one fixed **Active** section. Handle pending questions first, then read the finished reports, without hunting through project folders.

![Sessions from different workspaces appear together in one sidebar section](docs/preview.svg)

## Using the shelf

Pinned sessions come first, followed by waiting, finished unread, running and seen sessions. Drag within a group to reorder. Click **Active** or **Workspaces** to collapse either list and give the other more room. Both headings remain available to reopen the lists. The workspace list preference is stored in this browser. Use **Tidy** to dismiss idle, seen sessions except the open one.

- **×** dismisses a row without deleting the session or stopping work. Open it again from the workspace.
- **Pin** syncs with native pins. **Archive** changes the native archive. Confirming stop and archive interrupts active work.
- Sessions started by the scheduler are filtered when identifiable. Manually started conversations remain eligible even if a scheduled message arrives later.

**Launcher pin memory:** Use the original pin controls in the left navigation. Launchers moved to More stay there after restart; pinning them again is remembered too. The Plugins launcher stays fixed. This is separate from session pins.

## Local installation

Download and extract [the latest ZIP](https://github.com/FreeSuperSun/dsh-session-shelf/releases/latest/download/dsh-session-shelf.zip) or clone the repository. [MIT license](LICENSE). In DSH Settings → Plugins → Add plugin, choose the project directory and enable Session Shelf. Keep the directory in place and follow any reload prompt. No build or runtime dependencies are required. The target range is `>=0.3.0-rc.4 <0.4.0-0 || 0.4.0-alpha.1`, not a guarantee of compatibility for every release. Changes to the sidebar DOM and other sidebar plugins may affect layout. This is an independent community project.

When upgrading from the standalone Sidebar Pin Memory plugin, disable it first but leave it installed. Session Shelf attempts to import the old preferences still in the current profile. Verify the result before removing the old plugin.

## Privacy and limitations

The plugin uses session titles, status and workspace names. It reads local schedule storage and reads or decompresses candidate session logs to classify the first user or scheduled message. It polls its own host for scheduled IDs every five seconds. Large logs can be expensive. No external telemetry or model calls. Use a trusted, access-controlled DSH instance; the plugin is not an authentication layer.

Tracked IDs, order and collapse state are stored in browser storage and `integrations/dsh-session-shelf/state.json` under DSH home. Disabling hides the shelf without undoing native actions or deleting saved state. Concurrent windows may overwrite order. Run `npm test` for isolated tests. Please redact paths and titles in bug reports.

Launcher preferences store only unpinned launcher IDs in `integrations/dsh-session-shelf/navigation-pins.json` under the active DSH profile; they do not depend on browser storage or the desktop service port.
