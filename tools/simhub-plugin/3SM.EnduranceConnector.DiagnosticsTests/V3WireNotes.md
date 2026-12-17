# V3 wire replay: tyre metadata

Independent of payload trimming, the captured deployed parser normalizes `tyres.pitEntry.observedAt` to `capturedAt`, keeps wear and carcass zones, and omits `sessionTimeSeconds`, `lap` and `setsUsed`. This occurs even on untrimmed single-car frames from both 0.7.6.5 and 0.7.6.11. It is not loss of the separate root `pitVisits` list. A lossless metadata check therefore remains red; changing server normalization is outside this connector repair.
