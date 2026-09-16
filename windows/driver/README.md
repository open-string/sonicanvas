# Custom driver moved

The WaveRT driver is now an independent project: `sonicanvas-windows-driver`
(next to this repository in the local workspace). It contains the original
source, device manager, independent CMake/WDK builds, signing tools and provenance.

Sonicanvas Windows now integrates VB-CABLE. See [integration guide](../vbcable/README.zh.md).
The custom driver is no longer built, shipped, installed or managed by this application.
