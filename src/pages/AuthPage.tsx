import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { passwordRecovery, supabase } from "@/integrations/supabase/client";
import { motion } from "framer-motion";
import { LogIn, UserPlus, Mail, Lock, User } from "lucide-react";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { toast } from "sonner";

const PasswordRecoveryPage = () => {
  const [account, setAccount] = useState<string | null | undefined>(passwordRecovery ? undefined : null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let mounted = true;
    passwordRecovery?.session.then((email) => { if (mounted) setAccount(email); });
    return () => { mounted = false; };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account || !passwordRecovery || saving || done) return;
    if (password.length < 6 || password !== confirm) {
      setMessage(password.length < 6 ? "Gebruik minimaal 6 tekens." : "De wachtwoorden komen niet overeen.");
      return;
    }
    setSaving(true);
    setMessage("");
    try {
      const error = await passwordRecovery.update(password);
      if (error) {
        if (error.status === 401 || error.status === 403 || error.code === "session_not_found") setAccount(null);
        else setMessage(error.code === "same_password" ? "Kies een ander wachtwoord dan je vorige." : error.code === "weak_password" ? "Kies een sterker wachtwoord." : "Opslaan is niet gelukt. Probeer opnieuw.");
      } else {
        setPassword("");
        setConfirm("");
        setDone(true);
      }
    } catch {
      setMessage("Opslaan is niet gelukt. Probeer opnieuw.");
    } finally {
      setSaving(false);
    }
  };

  const inputStyle = "w-full rounded-md border border-border bg-secondary p-2.5 text-foreground";
  return (
    <main className="af af-auth min-h-screen flex items-center justify-center bg-background px-4">
      <section className="w-full max-w-md rounded-lg border border-border bg-card p-8">
        <h1 className="font-heading text-2xl font-black mb-4">Nieuw wachtwoord</h1>
        {done ? <><p role="status">Je wachtwoord is gewijzigd.</p><a className="underline" href="/auth/">Naar inloggen</a></>
          : account === undefined ? <p role="status">Resetlink controleren…</p>
          : !account ? <><p role="alert">Deze resetlink is ongeldig of verlopen.</p><a className="underline" href="/auth/?forgot=1">Vraag een nieuwe resetlink aan</a></>
          : <form onSubmit={submit} className="space-y-4">
              <p>Wachtwoord wijzigen voor <strong className="break-all">{account}</strong></p>
              <label className="block">Nieuw wachtwoord<input className={inputStyle} type="password" autoComplete="new-password" required minLength={6} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
              <label className="block">Herhaal wachtwoord<input className={inputStyle} type="password" autoComplete="new-password" required minLength={6} value={confirm} onChange={(e) => setConfirm(e.target.value)} /></label>
              {message && <p role="alert">{message}</p>}
              <button type="submit" disabled={saving} className="w-full rounded-md bg-gradient-racing p-2.5 font-bold text-primary-foreground disabled:opacity-50">{saving ? "Opslaan…" : "Wachtwoord opslaan"}</button>
            </form>}
      </section>
    </main>
  );
};

const LoginPage = ({ startForgot }: { startForgot: boolean }) => {
  const [isLogin, setIsLogin] = useState(true);
  const [isForgotPassword, setIsForgotPassword] = useState(startForgot);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const redirectTo = searchParams.get("redirect") || "/";

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/auth/?reset=1`,
    });
    if (error) {
      toast.error(error.message);
    } else {
      toast.success("Reset link verstuurd! Check je email.");
      setIsForgotPassword(false);
    }
    setLoading(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);

    if (isLogin) {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) {
        toast.error(error.message);
      } else {
        toast.success("Ingelogd!");
        navigate(redirectTo);
      }
    } else {
      const { error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: { display_name: displayName },
          emailRedirectTo: window.location.origin,
        },
      });
      if (error) {
        toast.error(error.message);
      } else {
        toast.success("Account aangemaakt! Check je email om te bevestigen.");
      }
    }
    setLoading(false);
  };

  return (
    <div className="min-h-screen bg-background">
      <Navbar />
      <main className="af af-auth pt-16 flex items-center justify-center min-h-screen">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="w-full max-w-md mx-4"
        >
          <div className="bg-card border border-border rounded-lg p-8 racing-stripe-left">
            <h1 className="font-heading text-2xl font-black mb-1">
              {isForgotPassword ? "WACHTWOORD RESET" : isLogin ? "INLOGGEN" : "REGISTREREN"}
            </h1>
            <p className="text-sm text-muted-foreground mb-6">
              {isForgotPassword ? "Vul je email in om een reset link te ontvangen" : isLogin ? "Log in met je account" : "Maak een nieuw account aan"}
            </p>

            {isForgotPassword ? (
              <form onSubmit={handleForgotPassword} className="space-y-4">
                <div>
                  <label className="text-sm font-medium text-muted-foreground mb-1.5 block">Email</label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="je@email.com"
                      className="w-full pl-10 pr-4 py-2.5 rounded-md bg-secondary border border-border text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                      required
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full py-2.5 rounded-md bg-gradient-racing text-primary-foreground font-heading font-bold text-sm uppercase tracking-wider hover:opacity-90 transition-opacity disabled:opacity-50"
                >
                  {loading ? "Versturen..." : "Reset link versturen"}
                </button>
              </form>
            ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {!isLogin && (
                <div>
                  <label className="text-sm font-medium text-muted-foreground mb-1.5 block">Naam</label>
                  <div className="relative">
                    <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <input
                      type="text"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="Je display naam"
                      className="w-full pl-10 pr-4 py-2.5 rounded-md bg-secondary border border-border text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                      required
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="text-sm font-medium text-muted-foreground mb-1.5 block">Email</label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="je@email.com"
                    className="w-full pl-10 pr-4 py-2.5 rounded-md bg-secondary border border-border text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                    required
                  />
                </div>
              </div>

              <div>
                <label className="text-sm font-medium text-muted-foreground mb-1.5 block">Wachtwoord</label>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full pl-10 pr-4 py-2.5 rounded-md bg-secondary border border-border text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                    minLength={6}
                    required
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 rounded-md bg-gradient-racing text-primary-foreground font-heading font-bold text-sm uppercase tracking-wider hover:opacity-90 transition-opacity disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {loading ? (
                  "Even geduld..."
                ) : isLogin ? (
                  <>
                    <LogIn className="w-4 h-4" />
                    Inloggen
                  </>
                ) : (
                  <>
                    <UserPlus className="w-4 h-4" />
                    Registreren
                  </>
                )}
              </button>
            </form>
            )}

            <div className="mt-6 text-center space-y-2">
              {!isForgotPassword && (
                <button
                  onClick={() => setIsLogin(!isLogin)}
                  className="block w-full text-sm text-muted-foreground hover:text-primary transition-colors"
                >
                  {isLogin ? "Nog geen account? Registreer hier" : "Al een account? Log hier in"}
                </button>
              )}
              {isLogin && (
                <button
                  onClick={() => setIsForgotPassword(!isForgotPassword)}
                  className="block w-full text-sm text-muted-foreground hover:text-primary transition-colors"
                >
                  {isForgotPassword ? "← Terug naar inloggen" : "Wachtwoord vergeten?"}
                </button>
              )}
            </div>
          </div>
        </motion.div>
      </main>
      <Footer />
    </div>
  );
};

const AuthPage = () => {
  const [params] = useSearchParams();
  return params.has("reset") ? <PasswordRecoveryPage /> : <LoginPage startForgot={params.has("forgot")} />;
};

export default AuthPage;