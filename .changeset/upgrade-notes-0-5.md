---
"svg-to-swiftui-core": minor
---

Upgrading from 0.4.0: an SVG with more than one color now converts to a layered SwiftUI `View` instead of a single `Shape`; pass `preserveColors: false` to keep one tintable `Shape`. Coordinates are written with 8 decimals by default instead of 10 (`precision` still overrides it). The new CSS dependencies declare Node.js 20.19 or newer.
