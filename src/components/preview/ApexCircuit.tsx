import { getTrackPhoto } from "@/lib/trackPhotos";
import { TrackMap } from "@/components/track-map/TrackMap";

export function ApexCircuit({ track, compact = false }: { track?: string | null; compact?: boolean }) {
  if (!track) return null;
  const photo = getTrackPhoto(track);
  return (
    <div className="af-art" aria-hidden="true">
      {!photo.includes("nurburgring-nordschleife.webp") && <img src={photo} alt="" loading="lazy" />}
      {!compact && <div><TrackMap track={track} decorative className="h-full w-full object-contain" fallbackStyle={{ filter: "invert(1)" }} /></div>}
    </div>
  );
}
