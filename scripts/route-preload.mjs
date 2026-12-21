// De hero-preload hoort alleen op de routes die de hero werkelijk renderen. De
// <head> is gedeeld door alle routes, dus zonder deze stap vraagt ELKE route de
// hero-afbeelding op (14,6 KB, fetchpriority=high) terwijl hij hem nooit toont -
// en dat concurreert met de kritieke JS. Alleen / (HomepagePrototype) en
// /homepage-prototype (Index) gebruiken HeroSection.
const HERO_PRELOAD_ROUTES = new Set(['/', '/homepage-prototype']);
const HERO_PRELOAD_RE = /\s*<link rel="preload" as="image" href="[^"]*hero-bg(?:-[^"]+|[.]webp)"(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
export const stripHeroPreload = (html, routePath) =>
  HERO_PRELOAD_ROUTES.has(routePath) ? html : html.replace(HERO_PRELOAD_RE, '')
    .replace(/\s*<link rel="(?:modulepreload|preload)" data-home-only (?:[^"'<>]|"[^"]*"|'[^']*')*>/g, '');
