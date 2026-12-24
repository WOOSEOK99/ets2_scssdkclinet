# Third-Party Open Source Licenses

This repository is licensed under the MIT License (`LICENSE`). The third-party components included or referenced by this project are listed below with their respective licenses.

## Included Components (MIT)

| Component | Source | Commit / Version | License | Location |
|---|---|---|---|---|
| **ts-map** | https://github.com/dariowouters/ts-map | `ae8b4c0e77c7af74ca5e76eef84d06e2864732eb` | MIT (Copyright 2017 Dario Wouters) | `tools/TsMap/` ([LICENSE](tools/TsMap/LICENSE)) |
| **NVIDIA libdeflate** | https://github.com/NVIDIA/libdeflate | `8ba9502fb30d2bf728592d121f0d402e40c8cb05` | MIT (Copyright 2016 Eric Biggers) | `tools/libdeflate/` ([COPYING](tools/libdeflate/COPYING)) |
| **QRCode.js** | https://github.com/davidshimjs/qrcodejs | `1.0.0` | MIT | `overlay/vendor/qrcode.min.js` ([qrcode.LICENSE.txt](overlay/vendor/qrcode.LICENSE.txt)) |
| **Newtonsoft.Json** | https://www.newtonsoft.com/json | `11.0.2` | MIT | NuGet package in `scs-client/` |

## Original Project References

- `nlhans/ets2-sdk-plugin` — SCS SDK C++ plugin base
- `RenCloud/scs-sdk-plugin` — SCS SDK C# client base
- `mike-koch/ets2-mobile-route-advisor` — legacy OpenLayers map tiles & coordinate formula
- `Unicor-p/SCS_Map_Tiles` — legacy ETS2 1.48 map tiles reference (MIT)

## Explicitly Excluded (Incompatible Copyleft Licenses)

The following projects were reviewed **for architectural reference only** and **no source code or assets were copied** into this repository to preserve MIT license compatibility:

- `truckermudgeon/maps` — **GPL-3.0** (not incorporated)
- `Nethercap/truck-companion` — **AGPL-3.0** (not incorporated)
