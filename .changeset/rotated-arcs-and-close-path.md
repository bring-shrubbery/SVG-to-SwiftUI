---
"svg-to-swiftui-core": patch
---

Fix paths that contain elliptical arcs with an x-axis rotation, and paths that keep drawing after a close path without a new `M`. Rotated arcs were placed wrongly whenever a path was normalized (winding correction, even-odd fills, path metrics for text paths and motion, marker directions, animated path values), and a segment after `Z` was joined to the wrong point when the path was reversed.
