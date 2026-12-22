import { useState, useEffect, useRef } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { User, Save, Gamepad2, TrendingUp, Shield, Info, Trophy, Flag, Car, UserPlus, X, Clock, ImagePlus, Plus, Camera, Loader2, MessageSquare, Link, CheckCircle2, RefreshCw, Lock, Gauge } from "lucide-react";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { toast } from "sonner";
import { Navigate, Link as RouterLink } from "react-router-dom";
import { useEnduranceCapabilities } from "@/features/endurance/repository/capabilitiesRepository";
import { profileWriteErrorMessage, unlinkOwnDiscordRpc, updateOwnRacingProfileRpc } from "@/features/profile/profileRpc";
import { canEditRatingsFromSource, ownRacingProfilePayload, ratingSourceLabel } from "@/features/profile/ratingOwnership";
import { RatingSync } from "@/features/profile/RatingSync";
import { useJoinTeam, useLeaveTeam } from "@/features/profile/useTeamAssignment";

type ProfileRow = {
  user_id: string;
  display_name: string | null;
  iracing_id: string | number | null;
  iracing_name: string | null;
  irating: number | null;
  safety_rating: string | null;
  avatar_url: string | null;
  discord_id: string | null;
  team_id: string | null;
  /** 'self' = zelf ingevuld, 'imported' = gezet door de resultatenimport/iRacing-sync. */
  rating_source: string | null;
  rating_updated_at: string | null;
};


type TeamOption = {
  id: string;
  name: string;
  color: string | null;
  logo_url: string | null;
};

type MyResult = {
  id: string;
  race_id: string;
  user_id: string;
  position: number | null;
  points: number | null;
  fastest_lap: boolean | null;
  incidents: number | null;
  dnf: boolean | null;
  races: {
    name: string;
    track: string;
    race_date: string;
  } | null;
};

const ProfilePage = () => {
  const { user, session, loading, isSuperAdmin, isEnduranceManager } = useAuth();
  const { capabilities: enduranceCapabilities } = useEnduranceCapabilities(user?.id, { isSuperAdmin, isEnduranceManager });
  // SimHub-koppelen volgt de capabilities, net als SimHubPairingPage.
  const canUseSimhub = Boolean(enduranceCapabilities.can_pair_own_device);
  const queryClient = useQueryClient();

  const { data: profile } = useQuery({
    queryKey: ["profile", user?.id],
    enabled: !!user,
    refetchOnMount: "always",
    queryFn: async (): Promise<ProfileRow | null> => {
      const { data, error } = await supabase
        .from("profiles")
        .select("*")
        .eq("user_id", user!.id)
        .maybeSingle();
      if (error) throw error;
      return data as ProfileRow | null;
    },
  });

  const { data: myResults } = useQuery({
    queryKey: ["my-results", user?.id],
    enabled: !!user,
    refetchOnMount: "always",
    queryFn: async (): Promise<MyResult[]> => {
      const { data, error } = await supabase
        .from("race_results")
        .select("*, races(name, track, race_date)")
        .eq("user_id", user!.id);
      if (error) throw error;
      return (data || []) as MyResult[];
    },
  });

  const { data: teams } = useQuery({
    queryKey: ["teams-list"],
    queryFn: async (): Promise<TeamOption[]> => {
      const { data, error } = await supabase.from("teams").select("id, name, color, logo_url");
      if (error) throw error;
      return (data || []) as TeamOption[];
    },
  });

  const { data: myCreationRequest } = useQuery({
    queryKey: ["my-creation-request", user?.id],
    enabled: !!user,
    refetchOnMount: "always",
    queryFn: async () => {
      const { data, error } = await supabase
        .from("team_creation_requests")
        .select("*")
        .eq("user_id", user!.id)
        .eq("status", "pending");
      if (error) throw error;
      return (data || [])[0] || null;
    },
  });

  // Team states
  const [selectedTeamId, setSelectedTeamId] = useState("");
  const [showNewTeamForm, setShowNewTeamForm] = useState(false);
  const [newTeamReq, setNewTeamReq] = useState({ name: "", description: "", color: "#f97316" });
  const [newTeamLogo, setNewTeamLogo] = useState("");

  // Profile states
  const [displayName, setDisplayName] = useState("");
  const [iracingId, setIracingId] = useState("");
  const [iracingName, setIracingName] = useState("");
  const [irating, setIrating] = useState("");
  const [safetyRating, setSafetyRating] = useState("");
  const hydratedProfileRef = useRef<string | null>(null);

  // De resultatenimport is eigenaar van de ratings zodra rating_source
  // 'imported' is; de RPC negeert self-service-waarden dan ook. De velden zijn
  // hier daarom alleen-lezen, met uitleg — anders lijkt opslaan te werken
  // terwijl er niets verandert.
  const canEditRatings = canEditRatingsFromSource(profile?.rating_source);
  const ratingsFromImport = !canEditRatings;
  const ratingsLabel = ratingSourceLabel(profile?.rating_source);
  const ratingsUpdatedAt = profile?.rating_updated_at
    ? new Date(profile.rating_updated_at).toLocaleDateString("nl-NL", { day: "numeric", month: "long", year: "numeric" })
    : null;

  // Avatar upload
  const [avatarUploading, setAvatarUploading] = useState(false);


  const unlinkDiscord = async () => {
    if (!user) return;
    try {
      await unlinkOwnDiscordRpc();
      toast.success("Discord ontkoppeld");
      queryClient.invalidateQueries({ queryKey: ["profile", user.id] });
    } catch (err: unknown) {
      toast.error(profileWriteErrorMessage(err, "Discord ontkoppelen mislukt"));
    }
  };

  const uploadAvatar = async (file: File) => {
    if (!user) return;
    setAvatarUploading(true);
    try {
      // Resize to max 256x256 via canvas
      const img = new Image();
      const url = URL.createObjectURL(file);
      await new Promise<void>((resolve) => {
        img.onload = () => resolve();
        img.src = url;
      });
      const canvas = document.createElement("canvas");
      const max = 256;
      const scale = Math.min(max / img.width, max / img.height, 1);
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);

      const blob: Blob = await new Promise((res) => canvas.toBlob((b) => res(b!), "image/jpeg", 0.85));
      const path = `${user.id}/avatar.jpg`;

      const { error: uploadError } = await supabase.storage
        .from("avatars")
        .upload(path, blob, { upsert: true, contentType: "image/jpeg" });
      if (uploadError) throw uploadError;

      const { data: { publicUrl } } = supabase.storage.from("avatars").getPublicUrl(path);
      const avatarUrl = `${publicUrl}?t=${Date.now()}`;

      const { error: updateError } = await supabase
        .from("profiles")
        .update({ avatar_url: avatarUrl })
        .eq("user_id", user.id);
      if (updateError) throw updateError;

      toast.success("Profielfoto opgeslagen!");
      queryClient.invalidateQueries({ queryKey: ["profile", user.id] });
      queryClient.invalidateQueries({ queryKey: ["drivers"] });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Upload mislukt");
    } finally {
      setAvatarUploading(false);
    }
  };

  useEffect(() => {
    if (!profile) return;
    const binding = JSON.stringify([profile.user_id, profile.iracing_id, profile.rating_source]);
    if (hydratedProfileRef.current === binding) return;
    hydratedProfileRef.current = binding;
    setDisplayName(profile.display_name || "");
    setIracingId(profile.iracing_id?.toString() ?? "");
    setIracingName(profile.iracing_name || "");
    setIrating(String(profile.irating ?? ""));
    setSafetyRating(profile.safety_rating || "");
  }, [profile]);

  const updateProfile = useMutation({
    mutationFn: async () => {
      // Alleen de kolommen die authenticated nog zelf mag schrijven. Een update
      // in plaats van een upsert: PostgREST zet bij een upsert ook user_id in de
      // DO UPDATE SET, en daar is bewust geen kolomrecht meer voor.
      const { error } = await supabase
        .from("profiles")
        .update(({
          display_name: displayName,
          iracing_name: iracingName || null,
        }))
        .eq("user_id", user!.id);
      if (error) throw error;

      // iracing_id, irating en safety_rating vallen buiten de kolomgrant en
      // gaan via de RPC, zodat een weigering zichtbaar wordt. Bij een
      // geïmporteerde rating gaan de bestaande waarden mee: de RPC laat
      // ratings met herkomst 'imported' staan, dus alleen de koppeling wijzigt.
      await updateOwnRacingProfileRpc(ownRacingProfilePayload({
        ratingSource: profile?.rating_source,
        savedId: profile?.iracing_id?.toString() ?? null,
        iracingId,
        iratingInput: irating,
        safetyRatingInput: safetyRating,
        currentIrating: profile?.irating ?? null,
        currentSafetyRating: profile?.safety_rating ?? null,
      }));
    },
    onSuccess: async () => {
      // Do not reuse the previous driver's editable draft on a second save.
      if (iracingId.trim() !== (profile?.iracing_id?.toString() ?? "")) {
        setIrating("");
        setSafetyRating("");
      }
      await queryClient.invalidateQueries({ queryKey: ["profile", user?.id] });
      toast.success("Profiel opgeslagen!");
    },
    onError: (err: unknown) => toast.error(profileWriteErrorMessage(err, "Profiel opslaan mislukt")),
  });

  // Direct team joinen: de RPC schrijft profiles.team_id én team_memberships in
  // één transactie, dus een mislukking laat geen half toegewezen team achter.
  const joinTeam = useJoinTeam(() => setSelectedTeamId(""));

  // Team verlaten: zelfde RPC-route, geen losse delete/update meer.
  const leaveTeam = useLeaveTeam();

  // Request creation of a brand-new team
  const submitCreationRequest = useMutation({
    mutationFn: async () => {
      if (!newTeamReq.name.trim()) throw new Error("Geef een teamnaam op");
      if (!session) throw new Error("Niet ingelogd");
      if (newTeamLogo && newTeamLogo.length > 100_000) throw new Error(`Logo te groot (${Math.round(newTeamLogo.length / 1024)}KB), gebruik een kleiner afbeelding`);
      const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/rest/v1/team_creation_requests`, {
        method: "POST",
        headers: {
          "apikey": import.meta.env.VITE_SUPABASE_ANON_KEY,
          "Authorization": `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
          "Prefer": "return=minimal",
        },
        body: JSON.stringify({
          user_id: user!.id,
          team_name: newTeamReq.name.trim(),
          team_description: newTeamReq.description.trim() || null,
          team_color: newTeamReq.color,
          logo_url: newTeamLogo || null,
          status: "pending",
        }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `HTTP ${res.status}`);
      }
    },
    onSuccess: () => {
      toast.success("Aanvraag ingediend! Een admin zal je verzoek beoordelen.");
      queryClient.invalidateQueries({ queryKey: ["my-creation-request"] });
      queryClient.invalidateQueries({ queryKey: ["team-creation-requests"] });
      setShowNewTeamForm(false);
      setNewTeamReq({ name: "", description: "", color: "#f97316" });
      setNewTeamLogo("");
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // Cancel pending creation request
  const cancelCreationRequest = useMutation({
    mutationFn: async (reqId: string) => {
      await supabase.from("team_creation_requests").delete().eq("id", reqId);
    },
    onSuccess: () => {
      toast.success("Aanvraag ingetrokken.");
      queryClient.invalidateQueries({ queryKey: ["my-creation-request"] });
      queryClient.invalidateQueries({ queryKey: ["team-creation-requests"] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // Stats from results
  const wins = (myResults || []).filter((r) => r.position === 1).length;
  const podiums = (myResults || []).filter((r) => (r.position ?? 0) <= 3).length;
  const totalPoints = (myResults || []).reduce((sum, r) => sum + (r.points || 0), 0);
  const avgFinish = myResults?.length
    ? ((myResults).reduce((s, r) => s + (r.position ?? 0), 0) / myResults.length).toFixed(1)
    : "—";

  if (loading) return null;
  if (!user) return <Navigate to="/auth" />;

  const currentTeam = (teams || []).find((t) => t.id === profile?.team_id);

  return (
    <div className="min-h-screen bg-background">
      <Navbar />
      <main className="pt-16">
        <section className="py-12">
          <div className="container mx-auto px-4 max-w-3xl">
            <div className="flex items-center gap-2 mb-1">
              <User className="w-5 h-5 text-primary" />
              <span className="text-sm font-medium text-primary uppercase tracking-[0.15em]">Account</span>
            </div>
            <h1 className="font-heading text-4xl font-black mb-4">MIJN PROFIEL</h1>
            <RouterLink
              to="/pitwall/"
              className="mb-8 inline-flex items-center gap-2 rounded-lg border border-orange-500/40 bg-orange-500/10 px-4 py-2.5 text-sm font-black text-orange-200 transition hover:border-orange-400 hover:bg-orange-500/20 hover:text-white"
            >
              <Gauge className="h-4 w-4" aria-hidden />
              Mijn Pitwall
            </RouterLink>

            {/* Stats overview */}
            {myResults && myResults.length > 0 && (
              <div className="grid grid-cols-4 gap-3 mb-8">
                {[
                  { label: "Punten", value: totalPoints, icon: Trophy },
                  { label: "Wins",   value: wins,        icon: Flag },
                  { label: "Podiums",value: podiums,     icon: Trophy },
                  { label: "Gem. finish", value: avgFinish, icon: User },
                ].map((s) => (
                  <div key={s.label} className="bg-card border border-border rounded-lg p-3 text-center">
                    <div className="font-heading font-black text-2xl">{s.value}</div>
                    <div className="text-[10px] text-muted-foreground uppercase tracking-wider mt-0.5">{s.label}</div>
                  </div>
                ))}
              </div>
            )}

            {/* Avatar upload */}
            <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="bg-card border border-border rounded-lg p-6 racing-stripe-left mb-6">
              <h2 className="font-heading font-bold text-lg mb-4 flex items-center gap-2">
                <Camera className="w-4 h-4 text-primary" /> Profielfoto
              </h2>
              <div className="flex items-center gap-5">
                {/* Avatar preview */}
                <div className="relative shrink-0">
                  {profile?.avatar_url ? (
                    <img
                      src={profile.avatar_url}
                      alt="Avatar"
                      className="w-20 h-20 rounded-2xl object-cover border-2 border-border"
                    />
                  ) : (
                    <div className="w-20 h-20 rounded-2xl bg-secondary border-2 border-border flex items-center justify-center">
                      <User className="w-8 h-8 text-muted-foreground opacity-40" />
                    </div>
                  )}
                  {avatarUploading && (
                    <div className="absolute inset-0 rounded-2xl bg-black/60 flex items-center justify-center">
                      <Loader2 className="w-6 h-6 text-white animate-spin" />
                    </div>
                  )}
                </div>

                <div>
                  <p className="text-sm text-muted-foreground mb-3">
                    Kies een foto die zichtbaar is op je driver profiel. Max 256×256px, JPEG/PNG.
                  </p>
                  <label className="flex items-center gap-2 px-4 py-2 rounded-md border border-dashed border-border hover:border-primary/50 bg-secondary/50 cursor-pointer transition-colors text-sm font-medium text-muted-foreground hover:text-foreground w-fit">
                    <ImagePlus className="w-4 h-4" />
                    {avatarUploading ? "Uploaden..." : profile?.avatar_url ? "Foto wijzigen" : "Foto kiezen"}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={avatarUploading}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) uploadAvatar(file);
                        e.target.value = "";
                      }}
                    />
                  </label>
                </div>
              </div>
            </motion.div>

            <div className="grid gap-6 md:grid-cols-2">
              {/* General info */}
              <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="bg-card border border-border rounded-lg p-6 racing-stripe-left">
                <h2 className="font-heading font-bold text-lg mb-4 flex items-center gap-2">
                  <User className="w-4 h-4 text-primary" /> Algemeen
                </h2>
                <div>
                  <label className="text-sm font-medium text-muted-foreground mb-1.5 block">Display Naam</label>
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    className="w-full px-4 py-2.5 rounded-md bg-secondary border border-border text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                  />
                  <p className="text-xs text-muted-foreground mt-1">Naam die zichtbaar is op de website</p>
                </div>
              </motion.div>

              {/* iRacing koppeling */}
              <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.05 }} className="bg-card border border-border rounded-lg p-6 racing-stripe-left">
                <h2 className="font-heading font-bold text-lg mb-1 flex items-center gap-2">
                  <Gamepad2 className="w-4 h-4 text-accent" /> iRacing Koppeling
                </h2>
                <div className="flex items-start gap-1.5 mb-4 p-2.5 rounded-md bg-blue-500/10 border border-blue-500/20">
                  <Info className="w-3.5 h-3.5 text-blue-400 shrink-0 mt-0.5" />
                  <p className="text-xs text-blue-300 leading-relaxed">
                    Je <strong>iRacing Customer ID</strong> wordt gebruikt om jouw naam automatisch te koppelen bij het importeren van race resultaten. Vind je ID op <strong>members.iracing.com</strong> → Account → Member Profile.
                  </p>
                </div>
                <div className="space-y-3">
                  <div>
                    <label className="text-sm font-medium text-muted-foreground mb-1.5 block">Customer ID</label>
                    <input
                      type="text"
                      value={iracingId}
                      onChange={(e) => setIracingId(e.target.value)}
                      placeholder="bv. 412301"
                      className="w-full px-4 py-2.5 rounded-md bg-secondary border border-border text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary/50"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium text-muted-foreground mb-1.5 block">iRacing Naam (exact)</label>
                    <input
                      type="text"
                      value={iracingName}
                      onChange={(e) => setIracingName(e.target.value)}
                      placeholder="bv. V. de Vos"
                      className="w-full px-4 py-2.5 rounded-md bg-secondary border border-border text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                    />
                    <p className="text-xs text-muted-foreground mt-1">Naam zoals hij verschijnt in iRacing resultaten (voor CSV import matching)</p>
                  </div>
                </div>
              </motion.div>

              {canUseSimhub && (
                <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.07 }} className="bg-card border border-border rounded-lg p-6 racing-stripe-left">
                  <h2 className="font-heading font-bold text-lg mb-1 flex items-center gap-2">
                    <Shield className="w-4 h-4 text-orange-400" /> SimHub telemetry koppeling
                  </h2>
                  <div className="flex items-start gap-1.5 mb-4 p-2.5 rounded-md bg-orange-500/10 border border-orange-500/20">
                    <Info className="w-3.5 h-3.5 text-orange-400 shrink-0 mt-0.5" />
                    <p className="text-xs text-orange-200/90 leading-relaxed">
                      Koppel je SimHub-installatie eenmalig aan je account voor live endurance-telemetry. Je race/team toewijzing gebeurt in het Endurance Control Center.
                    </p>
                  </div>
                  <RouterLink to="/simhub-koppelen" className="inline-flex items-center gap-2 rounded-lg bg-gradient-racing px-4 py-2.5 text-sm font-bold text-white shadow-lg shadow-orange-950/30 hover:opacity-90">
                    <Shield className="w-4 h-4" /> SimHub koppelen
                  </RouterLink>
                </motion.div>
              )}

              {/* iRating & Safety */}
              <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }} className="bg-card border border-border rounded-lg p-6 racing-stripe-left md:col-span-2">
                <h2 className="font-heading font-bold text-lg mb-4 flex items-center gap-2">
                  <TrendingUp className="w-4 h-4 text-blue-400" /> iRacing Rating
                  <span
                    className={`ml-auto inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-bold ${
                      ratingsFromImport
                        ? "border-blue-500/30 bg-blue-500/10 text-blue-300"
                        : "border-border bg-secondary text-muted-foreground"
                    }`}
                  >
                    {ratingsFromImport && <Lock className="w-3 h-3" />}
                    {ratingsLabel}
                  </span>
                </h2>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="text-sm font-medium text-muted-foreground mb-1.5 block flex items-center gap-1.5">
                      <TrendingUp className="w-3.5 h-3.5 text-blue-400" /> iRating
                    </label>
                    <input
                      type="number"
                      value={irating}
                      onChange={(e) => setIrating(e.target.value)}
                      readOnly={ratingsFromImport}
                      aria-readonly={ratingsFromImport}
                      placeholder="bv. 3450"
                      className={`w-full px-4 py-2.5 rounded-md bg-secondary border border-border text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary/50 ${ratingsFromImport ? "opacity-60 cursor-not-allowed" : ""}`}
                    />
                    {ratingsFromImport ? (
                      <p className="text-xs text-blue-300/90 mt-1 flex items-start gap-1.5">
                        <Info className="w-3 h-3 shrink-0 mt-0.5" />
                        <span>
                          <span>Deze waarde is automatisch bijgewerkt en kan hier niet worden aangepast.</span> {ratingsUpdatedAt && `(${ratingsUpdatedAt})`}
                        </span>
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground mt-1">
                        Jouw huidige iRating van iRacing (0–5000). Zodra de import je rating bijwerkt, wordt dit veld alleen-lezen.
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="text-sm font-medium text-muted-foreground mb-1.5 block flex items-center gap-1.5">
                      <Shield className="w-3.5 h-3.5 text-green-400" /> Safety Rating
                    </label>
                    <input
                      type="text"
                      value={safetyRating}
                      onChange={(e) => setSafetyRating(e.target.value)}
                      readOnly={ratingsFromImport}
                      aria-readonly={ratingsFromImport}
                      placeholder="bv. A 4.50"
                      className={`w-full px-4 py-2.5 rounded-md bg-secondary border border-border text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary/50 ${ratingsFromImport ? "opacity-60 cursor-not-allowed" : ""}`}
                    />
                    <p className="text-xs text-muted-foreground mt-1">
                      {ratingsFromImport
                        ? "Ook de Safety Rating is automatisch bijgewerkt en hier alleen-lezen."
                        : "Format: letter + getal (A 4.50, B 3.20), waarde 0.00–5.00."}
                    </p>
                  </div>
                </div>
                {profile && (
                  <RatingSync
                    key={`${user.id}:${profile.iracing_id}`}
                    savedId={profile.iracing_id?.toString() ?? null}
                    draftId={iracingId}
                    savingProfile={updateProfile.isPending}
                  />
                )}
              </motion.div>
            </div>

            {/* ── DISCORD KOPPELING ── */}
            <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }} className="bg-card border border-border rounded-lg p-6 racing-stripe-left mt-6">
              <h2 className="font-heading font-bold text-lg mb-4 flex items-center gap-2">
                <MessageSquare className="w-4 h-4 text-indigo-400" /> Discord Koppeling
              </h2>

              {profile?.discord_id ? (
                <div className="flex items-center justify-between p-3 rounded-md bg-green-500/10 border border-green-500/20">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-green-400" />
                    <span className="text-sm text-green-300">Discord gekoppeld</span>
                    <span className="text-xs text-muted-foreground font-mono">ID: {profile.discord_id}</span>
                  </div>
                  <button onClick={unlinkDiscord} className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold border border-border text-muted-foreground hover:text-destructive hover:border-destructive/50 transition-colors">
                    <X className="w-3 h-3" /> Ontkoppelen
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-start gap-1.5 p-2.5 rounded-md bg-indigo-500/10 border border-indigo-500/20">
                    <Info className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />
                    <p className="text-xs text-indigo-300 leading-relaxed">
                      Koppel je Discord aan je 3SM account om races aan te melden via Discord en automatisch je teamrol te ontvangen.
                    </p>
                  </div>
                  <ol className="text-sm text-muted-foreground space-y-1 pl-1">
                    <li><span className="text-foreground font-medium">1.</span> Ga naar de 3SM Discord server</li>
                    <li><span className="text-foreground font-medium">2.</span> Typ <code className="bg-secondary px-1.5 py-0.5 rounded text-xs font-mono">/koppel</code> in een kanaal</li>
                    <li><span className="text-foreground font-medium">3.</span> De bot stuurt je een persoonlijke link — open die en je bent klaar</li>
                  </ol>
                </div>
              )}
            </motion.div>

            {/* ── TEAM SECTIE ── */}
            <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }} className="bg-card border border-border rounded-lg p-6 racing-stripe-left mt-6">
              <h2 className="font-heading font-bold text-lg mb-4 flex items-center gap-2">
                <Car className="w-4 h-4 text-accent" /> Team
              </h2>

              {currentTeam ? (
                /* ── Already in a team ── */
                <div className="flex items-center justify-between p-3 rounded-md bg-secondary/50 border border-border">
                  <div className="flex items-center gap-3">
                    {currentTeam.logo_url ? (
                      <img src={currentTeam.logo_url} alt={currentTeam.name} className="w-8 h-8 object-contain rounded" />
                    ) : (
                      <div className="w-3 h-8 rounded-sm" style={{ backgroundColor: currentTeam.color }} />
                    )}
                    <div>
                      <div className="font-heading font-bold" style={{ color: currentTeam.color }}>{currentTeam.name}</div>
                      <div className="text-xs text-muted-foreground">Actief teamlid</div>
                    </div>
                  </div>
                  <button
                    onClick={() => leaveTeam.mutate()}
                    disabled={leaveTeam.isPending}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold border border-border text-muted-foreground hover:text-destructive hover:border-destructive/50 transition-colors"
                  >
                    <X className="w-3 h-3" /> Verlaten
                  </button>
                </div>
              ) : myCreationRequest ? (
                /* ── Pending new team request ── */
                <div className="flex items-center justify-between p-3 rounded-md bg-yellow-500/10 border border-yellow-500/20">
                  <div className="flex items-center gap-3">
                    {myCreationRequest.logo_url ? (
                      <img src={myCreationRequest.logo_url} alt="" className="w-8 h-8 object-contain rounded border border-border" />
                    ) : (
                      <div className="w-3 h-8 rounded-sm" style={{ backgroundColor: myCreationRequest.team_color }} />
                    )}
                    <div>
                      <div className="font-medium text-sm flex items-center gap-2">
                        <Clock className="w-3.5 h-3.5 text-yellow-400" />
                        Aanvraag ingediend: <strong>{myCreationRequest.team_name}</strong>
                      </div>
                      <div className="text-xs text-muted-foreground">Wacht op goedkeuring van een admin</div>
                    </div>
                  </div>
                  <button
                    onClick={() => cancelCreationRequest.mutate(myCreationRequest.id)}
                    disabled={cancelCreationRequest.isPending}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold border border-border text-muted-foreground hover:text-destructive hover:border-destructive/50 transition-colors"
                  >
                    <X className="w-3 h-3" /> Intrekken
                  </button>
                </div>
              ) : (
                /* ── No team yet ── */
                <div className="space-y-4">
                  {/* Join existing team */}
                  <div>
                    <p className="text-sm font-medium text-muted-foreground mb-2">Bestaand team joinen</p>
                    <div className="flex gap-3">
                      <select
                        value={selectedTeamId}
                        onChange={(e) => setSelectedTeamId(e.target.value)}
                        className="flex-1 px-4 py-2.5 rounded-md bg-secondary border border-border text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                      >
                        <option value="">Kies een team...</option>
                        {(teams || []).map((t) => (
                          <option key={t.id} value={t.id}>{t.name}</option>
                        ))}
                      </select>
                      <button
                        onClick={() => { if (selectedTeamId) joinTeam.mutate(selectedTeamId); }}
                        disabled={!selectedTeamId || joinTeam.isPending}
                        className="flex items-center gap-2 px-4 py-2.5 rounded-md bg-primary/10 border border-primary/30 text-primary font-heading font-bold text-sm hover:bg-primary/20 disabled:opacity-50 transition-colors"
                      >
                        <UserPlus className="w-4 h-4" />
                        {joinTeam.isPending ? "..." : "Joinen"}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <div className="flex-1 h-px bg-border" />
                    <span className="text-xs text-muted-foreground uppercase tracking-wider">of</span>
                    <div className="flex-1 h-px bg-border" />
                  </div>

                  {/* Request new team */}
                  {!showNewTeamForm ? (
                    <button
                      onClick={() => setShowNewTeamForm(true)}
                      className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-md border border-dashed border-border text-sm text-muted-foreground hover:text-foreground hover:border-accent/50 transition-colors"
                    >
                      <Plus className="w-4 h-4" /> Nieuw team aanvragen
                    </button>
                  ) : (
                    <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} className="space-y-3 p-4 rounded-md bg-secondary/30 border border-border">
                      <div className="flex items-center justify-between mb-1">
                        <p className="text-sm font-bold uppercase tracking-wider">Nieuw team aanvragen</p>
                        <button onClick={() => { setShowNewTeamForm(false); setNewTeamLogo(""); }} className="text-muted-foreground hover:text-foreground"><X className="w-4 h-4" /></button>
                      </div>

                      <div>
                        <label className="text-xs font-medium text-muted-foreground mb-1 block">Team naam *</label>
                        <input
                          type="text"
                          value={newTeamReq.name}
                          onChange={(e) => setNewTeamReq({ ...newTeamReq, name: e.target.value })}
                          placeholder="bv. Lightning Racing"
                          className="w-full px-3 py-2 rounded-md bg-secondary border border-border text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                        />
                      </div>

                      <div>
                        <label className="text-xs font-medium text-muted-foreground mb-1 block">Beschrijving</label>
                        <input
                          type="text"
                          value={newTeamReq.description}
                          onChange={(e) => setNewTeamReq({ ...newTeamReq, description: e.target.value })}
                          placeholder="Korte omschrijving van het team"
                          className="w-full px-3 py-2 rounded-md bg-secondary border border-border text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="text-xs font-medium text-muted-foreground mb-1 block">Teamkleur</label>
                          <div className="flex gap-2">
                            <input type="color" value={newTeamReq.color} onChange={(e) => setNewTeamReq({ ...newTeamReq, color: e.target.value })} className="w-10 h-9 rounded-md border border-border cursor-pointer bg-secondary shrink-0" />
                            <input type="text" value={newTeamReq.color} onChange={(e) => setNewTeamReq({ ...newTeamReq, color: e.target.value })} className="flex-1 px-3 py-2 rounded-md bg-secondary border border-border text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/50" />
                          </div>
                        </div>

                        <div>
                          <label className="text-xs font-medium text-muted-foreground mb-1 block">Team logo</label>
                          <div className="flex items-center gap-2">
                            <label className="flex items-center gap-1.5 px-3 py-2 rounded-md border border-dashed border-border hover:border-primary/50 bg-secondary/50 cursor-pointer transition-colors text-xs text-muted-foreground">
                              <ImagePlus className="w-3.5 h-3.5" />
                              {newTeamLogo ? "Gewijzigd" : "Upload..."}
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(e) => {
                                  const file = e.target.files?.[0];
                                  if (!file) return;
                                  const img = new Image();
                                  const url = URL.createObjectURL(file);
                                  img.onload = () => {
                                    const canvas = document.createElement("canvas");
                                    const max = 256;
                                    const scale = Math.min(max / img.width, max / img.height, 1);
                                    canvas.width = Math.round(img.width * scale);
                                    canvas.height = Math.round(img.height * scale);
                                    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
                                    setNewTeamLogo(canvas.toDataURL("image/png"));
                                    URL.revokeObjectURL(url);
                                  };
                                  img.src = url;
                                }}
                              />
                            </label>
                            {newTeamLogo && (
                              <div className="flex items-center gap-1">
                                <img src={newTeamLogo} alt="preview" className="w-8 h-8 object-contain rounded border border-border" />
                                <button onClick={() => setNewTeamLogo("")} className="text-muted-foreground hover:text-destructive"><X className="w-3 h-3" /></button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>

                      <button
                        onClick={() => submitCreationRequest.mutate()}
                        disabled={!newTeamReq.name.trim() || submitCreationRequest.isPending}
                        className="flex items-center gap-2 px-4 py-2 rounded-md bg-gradient-racing text-white font-heading font-bold text-sm uppercase tracking-wider hover:opacity-90 disabled:opacity-50 transition-opacity"
                      >
                        <Plus className="w-4 h-4" />
                        {submitCreationRequest.isPending ? "Indienen..." : "Aanvraag indienen"}
                      </button>
                    </motion.div>
                  )}
                </div>
              )}
            </motion.div>

            <div className="mt-6">
              <button
                onClick={() => updateProfile.mutate()}
                disabled={updateProfile.isPending}
                className="flex items-center gap-2 px-6 py-2.5 rounded-md bg-gradient-racing text-white font-heading font-bold text-sm uppercase tracking-wider hover:opacity-90 transition-opacity disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                {updateProfile.isPending ? "Opslaan..." : "Profiel Opslaan"}
              </button>
            </div>

            {/* Race history */}
            {myResults && myResults.length > 0 && (
              <div className="mt-10">
                <h2 className="font-heading text-xl font-black mb-4">RACE GESCHIEDENIS</h2>
                <div className="bg-card border border-border rounded-lg overflow-hidden">
                  <div className="grid grid-cols-[3rem_1fr_4rem_4rem] gap-2 px-4 py-2.5 bg-secondary/40 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    <span>Pos</span><span>Race</span><span className="text-center">Inc.</span><span className="text-center">Pts</span>
                  </div>
                  {[...(myResults || [])].sort((a, b) => new Date(b.races?.race_date || 0).getTime() - new Date(a.races?.race_date || 0).getTime()).map((r) => (
                    <div key={r.id} className="grid grid-cols-[3rem_1fr_4rem_4rem] gap-2 px-4 py-2.5 items-center border-b border-border/40 hover:bg-secondary/20 transition-colors">
                      <span className={`font-heading font-black text-lg ${r.position === 1 ? "text-yellow-400" : (r.position ?? 0) <= 3 ? "text-primary" : "text-muted-foreground"}`}>
                        {r.dnf ? "DNF" : r.position}
                      </span>
                      <div>
                        <div className="font-medium text-sm truncate">{r.races?.name || "Race"}</div>
                        <div className="text-xs text-muted-foreground">{r.races?.track} {r.races?.race_date && `· ${new Date(r.races.race_date).toLocaleDateString("nl-NL")}`}</div>
                      </div>
                      <span className={`text-center text-sm ${(r.incidents ?? 0) > 4 ? "text-red-400" : "text-muted-foreground"}`}>{r.incidents ?? "—"}x</span>
                      <span className="text-center font-heading font-black">{r.points}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
};

export default ProfilePage;
