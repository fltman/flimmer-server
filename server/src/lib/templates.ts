/** Built-in project templates and their translations (pure data, unit-tested in test/). */

// ============================================
// Template Types
// ============================================

export interface TemplateShot {
  description: string;
  shotType: string;
  cameraMovement: string;
  duration: number;
}

export interface TemplateScene {
  name: string;
  description: string;
  shots: TemplateShot[];
}

export interface TemplateStory {
  name: string;
  scenes: TemplateScene[];
}

export interface Template {
  id: string;
  name: string;
  description: string;
  category: string;
  estimatedDuration: number;
  stories: TemplateStory[];
}

// ============================================
// Built-in Templates
// ============================================

export const TEMPLATES: Template[] = [
  {
    id: 'commercial-30s',
    name: '30-Second Commercial',
    description: 'Classic 30-second TV commercial structure with hero product shots',
    category: 'commercial',
    estimatedDuration: 30,
    stories: [
      {
        name: 'Main Story',
        scenes: [
          {
            name: 'Scene 1: Hook',
            description: 'Opening hook to grab attention in first 3 seconds',
            shots: [
              { description: 'Wide establishing shot', shotType: 'wide', cameraMovement: 'static', duration: 3 },
              { description: 'Close-up of key problem/pain point', shotType: 'close-up', cameraMovement: 'slow_push', duration: 2 },
            ]
          },
          {
            name: 'Scene 2: Product Reveal',
            description: 'Introduce the product as the solution',
            shots: [
              { description: 'Product hero shot', shotType: 'medium', cameraMovement: 'orbit', duration: 3 },
              { description: 'Product in use - lifestyle shot', shotType: 'medium_wide', cameraMovement: 'tracking', duration: 4 },
            ]
          },
          {
            name: 'Scene 3: Benefits',
            description: 'Show key benefits and features',
            shots: [
              { description: 'Benefit montage shot 1', shotType: 'close-up', cameraMovement: 'static', duration: 2 },
              { description: 'Benefit montage shot 2', shotType: 'close-up', cameraMovement: 'static', duration: 2 },
              { description: 'Benefit montage shot 3', shotType: 'medium', cameraMovement: 'pan', duration: 2 },
            ]
          },
          {
            name: 'Scene 4: Call to Action',
            description: 'Closing with brand and CTA',
            shots: [
              { description: 'Final product beauty shot', shotType: 'close-up', cameraMovement: 'slow_push', duration: 3 },
              { description: 'Logo and CTA card', shotType: 'full', cameraMovement: 'static', duration: 3 },
            ]
          }
        ]
      }
    ]
  },
  {
    id: 'music-video',
    name: 'Music Video',
    description: 'Standard music video structure with performance and narrative scenes',
    category: 'music',
    estimatedDuration: 210,
    stories: [
      {
        name: 'Main Story',
        scenes: [
          {
            name: 'Scene 1: Intro/Atmosphere',
            description: 'Set the mood before the music starts',
            shots: [
              { description: 'Atmospheric establishing shot', shotType: 'wide', cameraMovement: 'slow_drone', duration: 4 },
              { description: 'Artist silhouette or detail shot', shotType: 'close-up', cameraMovement: 'rack_focus', duration: 3 },
            ]
          },
          {
            name: 'Scene 2: Verse 1 - Performance',
            description: 'Artist performing first verse',
            shots: [
              { description: 'Wide performance shot', shotType: 'wide', cameraMovement: 'tracking', duration: 4 },
              { description: 'Medium performance shot', shotType: 'medium', cameraMovement: 'handheld', duration: 3 },
              { description: 'Close-up lip sync', shotType: 'close-up', cameraMovement: 'static', duration: 3 },
            ]
          },
          {
            name: 'Scene 3: Chorus - High Energy',
            description: 'Visual climax matching chorus energy',
            shots: [
              { description: 'Dynamic wide with movement', shotType: 'wide', cameraMovement: 'crane', duration: 3 },
              { description: 'Fast cuts montage', shotType: 'various', cameraMovement: 'whip_pan', duration: 2 },
              { description: 'Hero shot with lighting', shotType: 'medium', cameraMovement: 'orbit', duration: 4 },
            ]
          },
          {
            name: 'Scene 4: Narrative',
            description: 'Story/concept intercut',
            shots: [
              { description: 'Narrative establishing shot', shotType: 'wide', cameraMovement: 'dolly', duration: 4 },
              { description: 'Character interaction', shotType: 'medium', cameraMovement: 'handheld', duration: 3 },
              { description: 'Emotional close-up', shotType: 'extreme_close-up', cameraMovement: 'slow_push', duration: 3 },
            ]
          },
          {
            name: 'Scene 5: Outro',
            description: 'Closing visual',
            shots: [
              { description: 'Final wide shot pulling away', shotType: 'wide', cameraMovement: 'crane_up', duration: 5 },
            ]
          }
        ]
      }
    ]
  },
  {
    id: 'short-film',
    name: 'Short Film (5 min)',
    description: 'Three-act narrative structure for a 5-minute short film',
    category: 'narrative',
    estimatedDuration: 300,
    stories: [
      {
        name: 'Act 1: Setup',
        scenes: [
          {
            name: 'Scene 1: Opening',
            description: 'Establish world, tone, and protagonist',
            shots: [
              { description: 'Establishing wide shot of location', shotType: 'wide', cameraMovement: 'static', duration: 5 },
              { description: 'Character introduction', shotType: 'medium', cameraMovement: 'tracking', duration: 4 },
              { description: 'Detail shot revealing character trait', shotType: 'close-up', cameraMovement: 'static', duration: 3 },
            ]
          },
          {
            name: 'Scene 2: Inciting Incident',
            description: 'Something disrupts the status quo',
            shots: [
              { description: 'Reaction shot', shotType: 'close-up', cameraMovement: 'snap_zoom', duration: 2 },
              { description: 'Context reveal', shotType: 'wide', cameraMovement: 'pan', duration: 4 },
            ]
          }
        ]
      },
      {
        name: 'Act 2: Confrontation',
        scenes: [
          {
            name: 'Scene 3: Rising Action',
            description: 'Character faces obstacles',
            shots: [
              { description: 'Tension building wide', shotType: 'wide', cameraMovement: 'slow_push', duration: 5 },
              { description: 'Over-the-shoulder dialogue', shotType: 'over_shoulder', cameraMovement: 'static', duration: 4 },
              { description: 'Reverse shot dialogue', shotType: 'over_shoulder', cameraMovement: 'static', duration: 4 },
            ]
          },
          {
            name: 'Scene 4: Climax',
            description: 'Peak dramatic moment',
            shots: [
              { description: 'Dramatic wide reveal', shotType: 'wide', cameraMovement: 'crane', duration: 4 },
              { description: 'Intense close-up', shotType: 'extreme_close-up', cameraMovement: 'handheld', duration: 3 },
            ]
          }
        ]
      },
      {
        name: 'Act 3: Resolution',
        scenes: [
          {
            name: 'Scene 5: Resolution',
            description: 'Character changed, new equilibrium',
            shots: [
              { description: 'Quiet reflection shot', shotType: 'medium', cameraMovement: 'static', duration: 5 },
              { description: 'Final wide shot mirroring opening', shotType: 'wide', cameraMovement: 'pull_back', duration: 6 },
            ]
          }
        ]
      }
    ]
  },
  {
    id: 'documentary',
    name: 'Documentary Segment',
    description: 'Interview-driven documentary segment with B-roll structure',
    category: 'documentary',
    estimatedDuration: 180,
    stories: [
      {
        name: 'Main Story',
        scenes: [
          {
            name: 'Scene 1: Cold Open',
            description: 'Compelling opening that hooks the viewer',
            shots: [
              { description: 'Cinematic B-roll of subject', shotType: 'wide', cameraMovement: 'slow_drone', duration: 5 },
              { description: 'Sound bite from key interview', shotType: 'medium', cameraMovement: 'static', duration: 4 },
            ]
          },
          {
            name: 'Scene 2: Interview A',
            description: 'Primary interview subject',
            shots: [
              { description: 'Interview medium shot', shotType: 'medium', cameraMovement: 'static', duration: 10 },
              { description: 'Interview close-up', shotType: 'close-up', cameraMovement: 'static', duration: 5 },
              { description: 'Cutaway B-roll', shotType: 'various', cameraMovement: 'various', duration: 5 },
            ]
          },
          {
            name: 'Scene 3: B-Roll Sequence',
            description: 'Visual storytelling sequence',
            shots: [
              { description: 'Location wide', shotType: 'wide', cameraMovement: 'tracking', duration: 4 },
              { description: 'Process detail', shotType: 'close-up', cameraMovement: 'macro', duration: 3 },
              { description: 'People in action', shotType: 'medium', cameraMovement: 'handheld', duration: 4 },
            ]
          },
          {
            name: 'Scene 4: Closing',
            description: 'Wrap up with final thought',
            shots: [
              { description: 'Final interview moment', shotType: 'close-up', cameraMovement: 'slow_push', duration: 5 },
              { description: 'Closing B-roll', shotType: 'wide', cameraMovement: 'pull_back', duration: 5 },
            ]
          }
        ]
      }
    ]
  },
  {
    id: 'animation',
    name: 'Animation Project',
    description: 'Storyboard-first animation workflow with character sheets, layouts, and final renders',
    category: 'animation',
    estimatedDuration: 120,
    stories: [
      {
        name: 'Pre-Production',
        scenes: [
          {
            name: 'Scene 1: Character Sheets',
            description: 'Define character designs, turnarounds, and expression sheets',
            shots: [
              { description: 'Main character front view', shotType: 'full', cameraMovement: 'static', duration: 3 },
              { description: 'Main character turnaround', shotType: 'full', cameraMovement: 'static', duration: 3 },
              { description: 'Expression sheet - key emotions', shotType: 'close-up', cameraMovement: 'static', duration: 3 },
            ]
          },
          {
            name: 'Scene 2: Background Layouts',
            description: 'Environment designs and color keys',
            shots: [
              { description: 'Primary location layout', shotType: 'wide', cameraMovement: 'static', duration: 4 },
              { description: 'Secondary location layout', shotType: 'wide', cameraMovement: 'static', duration: 4 },
            ]
          }
        ]
      },
      {
        name: 'Production',
        scenes: [
          {
            name: 'Scene 3: Opening Sequence',
            description: 'Animated opening establishing mood and setting',
            shots: [
              { description: 'Wide establishing pan across environment', shotType: 'wide', cameraMovement: 'pan', duration: 5 },
              { description: 'Character entrance', shotType: 'medium', cameraMovement: 'static', duration: 4 },
              { description: 'Close-up reaction', shotType: 'close-up', cameraMovement: 'slow_push', duration: 3 },
            ]
          },
          {
            name: 'Scene 4: Action Sequence',
            description: 'Key animated action or dialogue scene',
            shots: [
              { description: 'Two-shot dialogue', shotType: 'medium', cameraMovement: 'static', duration: 5 },
              { description: 'Over-shoulder reaction', shotType: 'over_shoulder', cameraMovement: 'static', duration: 3 },
              { description: 'Wide action shot with camera follow', shotType: 'wide', cameraMovement: 'tracking', duration: 4 },
              { description: 'Impact close-up', shotType: 'extreme_close-up', cameraMovement: 'static', duration: 2 },
            ]
          },
          {
            name: 'Scene 5: Closing',
            description: 'Resolution and end card',
            shots: [
              { description: 'Final character pose', shotType: 'medium', cameraMovement: 'static', duration: 4 },
              { description: 'Pull-back to wide closing shot', shotType: 'wide', cameraMovement: 'pull_back', duration: 5 },
            ]
          }
        ]
      }
    ]
  },
  {
    id: 'blank',
    name: 'Blank Project',
    description: 'Empty starting point - build your project structure from scratch',
    category: 'general',
    estimatedDuration: 0,
    stories: [
      {
        name: 'Story 1',
        scenes: [
          {
            name: 'Scene 1',
            description: '',
            shots: []
          }
        ]
      }
    ]
  }
];

// ============================================
// Languages
// ============================================

export type TemplateLang = 'en' | 'sv';
export const TEMPLATE_LANGS: TemplateLang[] = ['en', 'sv'];

/**
 * The language for template text, from `?lang=` (`sv-SE` counts as `sv`); English otherwise,
 * as before languages existed. `Accept-Language` is deliberately not used: the web client is in
 * English, and a browser set to Swedish would get Swedish templates in an English UI.
 */
export function resolveTemplateLang(query: unknown): TemplateLang {
  if (typeof query !== 'string') return 'en';
  const base = query.trim().toLowerCase().split(/[-_]/)[0];
  return TEMPLATE_LANGS.find((l) => l === base) ?? 'en';
}

/** The user-visible text of a template, in the same shape (same order and counts) as the template. */
export interface TemplateText {
  name: string;
  description: string;
  stories: { name: string; scenes: { name: string; description: string; shots: string[] }[] }[];
}

/** Swedish text by template id. Shot types and camera movements are codes, not text. */
const SV: Record<string, TemplateText> = {
  'commercial-30s': {
    name: 'Reklamfilm, 30 sekunder',
    description: 'Klassisk tv-reklam på 30 sekunder med produkten i centrum',
    stories: [{
      name: 'Huvudberättelse',
      scenes: [
        { name: 'Scen 1: Krok', description: 'En öppning som fångar uppmärksamheten under de första tre sekunderna',
          shots: ['Etablerande vidbild', 'Närbild på problemet eller behovet'] },
        { name: 'Scen 2: Produkten visas', description: 'Presentera produkten som lösningen',
          shots: ['Hjältebild på produkten', 'Produkten i användning – livsstilsbild'] },
        { name: 'Scen 3: Fördelar', description: 'Visa de viktigaste fördelarna och funktionerna',
          shots: ['Fördelsmontage, bild 1', 'Fördelsmontage, bild 2', 'Fördelsmontage, bild 3'] },
        { name: 'Scen 4: Uppmaning', description: 'Avslutning med varumärke och uppmaning',
          shots: ['Sista snygga bilden på produkten', 'Logotyp och uppmaning'] },
      ],
    }],
  },
  'music-video': {
    name: 'Musikvideo',
    description: 'Vanlig musikvideostruktur med framträdande och berättande scener',
    stories: [{
      name: 'Huvudberättelse',
      scenes: [
        { name: 'Scen 1: Intro och stämning', description: 'Sätt stämningen innan musiken börjar',
          shots: ['Stämningsfull etablerande bild', 'Artistens siluett eller en detaljbild'] },
        { name: 'Scen 2: Vers 1 – framträdande', description: 'Artisten framför första versen',
          shots: ['Framträdande i vidbild', 'Framträdande i halvbild', 'Närbild med läppsynk'] },
        { name: 'Scen 3: Refräng – hög energi', description: 'Visuell höjdpunkt i takt med refrängens energi',
          shots: ['Dynamisk vidbild med rörelse', 'Montage med snabba klipp', 'Hjältebild med ljussättning'] },
        { name: 'Scen 4: Berättelse', description: 'Berättelsen eller konceptet inklippt',
          shots: ['Etablerande bild för berättelsen', 'Personerna möts', 'Känslosam närbild'] },
        { name: 'Scen 5: Outro', description: 'Avslutande bild',
          shots: ['Sista vidbilden som drar sig undan'] },
      ],
    }],
  },
  'short-film': {
    name: 'Kortfilm (5 min)',
    description: 'Berättelse i tre akter för en kortfilm på fem minuter',
    stories: [
      { name: 'Akt 1: Uppbyggnad', scenes: [
        { name: 'Scen 1: Öppning', description: 'Etablera världen, tonen och huvudpersonen',
          shots: ['Etablerande vidbild av platsen', 'Huvudpersonen presenteras', 'Detaljbild som visar ett karaktärsdrag'] },
        { name: 'Scen 2: Utlösande händelse', description: 'Något rubbar det invanda',
          shots: ['Reaktionsbild', 'Sammanhanget avslöjas'] },
      ] },
      { name: 'Akt 2: Konfrontation', scenes: [
        { name: 'Scen 3: Stigande handling', description: 'Huvudpersonen möter hinder',
          shots: ['Vidbild där spänningen byggs upp', 'Dialog över axeln', 'Motbild i dialogen'] },
        { name: 'Scen 4: Klimax', description: 'Den dramatiska höjdpunkten',
          shots: ['Dramatisk vidbild som avslöjar', 'Intensiv närbild'] },
      ] },
      { name: 'Akt 3: Upplösning', scenes: [
        { name: 'Scen 5: Upplösning', description: 'Huvudpersonen har förändrats, en ny jämvikt',
          shots: ['Stilla eftertanke', 'Sista vidbilden speglar öppningen'] },
      ] },
    ],
  },
  documentary: {
    name: 'Dokumentärt inslag',
    description: 'Intervjudrivet dokumentärt inslag med klippbilder (B-roll)',
    stories: [{
      name: 'Huvudberättelse',
      scenes: [
        { name: 'Scen 1: Kall öppning', description: 'En gripande öppning som fångar tittaren',
          shots: ['Filmisk klippbild av ämnet', 'Citat ur nyckelintervjun'] },
        { name: 'Scen 2: Intervju A', description: 'Den viktigaste intervjupersonen',
          shots: ['Intervju i halvbild', 'Intervju i närbild', 'Inklippt B-roll'] },
        { name: 'Scen 3: B-roll-sekvens', description: 'Visuellt berättande',
          shots: ['Vidbild av platsen', 'Detalj ur arbetet', 'Människor i arbete'] },
        { name: 'Scen 4: Avslutning', description: 'Knyt ihop med en sista tanke',
          shots: ['Sista ögonblicket ur intervjun', 'Avslutande B-roll'] },
      ],
    }],
  },
  animation: {
    name: 'Animationsprojekt',
    description: 'Arbetsflöde som börjar i storyboarden, med karaktärsblad, layouter och slutrenderingar',
    stories: [
      { name: 'Förproduktion', scenes: [
        { name: 'Scen 1: Karaktärsblad', description: 'Bestäm karaktärsdesign, vändningar och uttrycksblad',
          shots: ['Huvudpersonen framifrån', 'Huvudpersonen runtom', 'Uttrycksblad – de viktigaste känslorna'] },
        { name: 'Scen 2: Bakgrundslayouter', description: 'Miljödesign och färgnycklar',
          shots: ['Layout för huvudplatsen', 'Layout för en andra plats'] },
      ] },
      { name: 'Produktion', scenes: [
        { name: 'Scen 3: Öppningssekvens', description: 'Animerad öppning som sätter stämning och miljö',
          shots: ['Etablerande panorering över miljön', 'Huvudpersonen kommer in', 'Reaktion i närbild'] },
        { name: 'Scen 4: Actionsekvens', description: 'En viktig animerad action- eller dialogscen',
          shots: ['Dialog i tvåbild', 'Reaktion över axeln', 'Actionbild i vidbild där kameran följer med',
            'Närbild på smällen'] },
        { name: 'Scen 5: Avslutning', description: 'Upplösning och slutskylt',
          shots: ['Huvudpersonens sista pose', 'Drar sig tillbaka till en avslutande vidbild'] },
      ] },
    ],
  },
  blank: {
    name: 'Tomt projekt',
    description: 'Tom startpunkt – bygg upp projektets struktur från grunden',
    stories: [{ name: 'Story 1', scenes: [{ name: 'Scen 1', description: '', shots: [] }] }],
  },
};

const TRANSLATIONS: Record<Exclude<TemplateLang, 'en'>, Record<string, TemplateText>> = { sv: SV };

/** The template's English text, in the `TemplateText` shape. */
export function templateText(t: Template): TemplateText {
  return {
    name: t.name,
    description: t.description,
    stories: t.stories.map((st) => ({
      name: st.name,
      scenes: st.scenes.map((sc) => ({ name: sc.name, description: sc.description, shots: sc.shots.map((sh) => sh.description) })),
    })),
  };
}

/** Whether a translation has the template's exact shape, so it can be laid over it by position. */
export function matchesShape(t: Template, text: TemplateText): boolean {
  return text.stories.length === t.stories.length && t.stories.every((st, i) =>
    text.stories[i].scenes.length === st.scenes.length && st.scenes.every((sc, j) =>
      text.stories[i].scenes[j].shots.length === sc.shots.length));
}

/**
 * The template with its user-visible text in `lang`; the structure, ids, shot types, camera
 * movements and durations stay the same. Falls back to English for a missing translation.
 */
export function localizeTemplate(t: Template, lang: TemplateLang): Template {
  if (lang === 'en') return t;
  const text = TRANSLATIONS[lang][t.id];
  if (!text || !matchesShape(t, text)) return t;
  return {
    ...t,
    name: text.name,
    description: text.description,
    stories: t.stories.map((st, i) => ({
      name: text.stories[i].name,
      scenes: st.scenes.map((sc, j) => ({
        name: text.stories[i].scenes[j].name,
        description: text.stories[i].scenes[j].description,
        shots: sc.shots.map((sh, k) => ({ ...sh, description: text.stories[i].scenes[j].shots[k] })),
      })),
    })),
  };
}

export function translation(lang: Exclude<TemplateLang, 'en'>, id: string): TemplateText | undefined {
  return TRANSLATIONS[lang][id];
}

/** The project description written when a template is applied. */
export function createdFromTemplateDescription(name: string, lang: TemplateLang): string {
  return lang === 'sv' ? `Skapad från mallen: ${name}` : `Created from template: ${name}`;
}
