/** Deterministic, grounded icebreakers used when no AI provider is available (graceful degradation). */
import type { Style } from './prompts.js';

export interface Fact { id: string; type: 'shared_interest' | 'their_interest' | 'their_prompt' | 'shared_language' | 'their_profession'; value: string; extra?: string }
export interface Suggestion { text: string; facts: string[]; generic?: boolean }

type Lang = 'en' | 'ar' | 'nl' | 'fr' | 'es' | 'de' | 'it' | 'pt' | 'tr';
const T: Record<Lang, { shared: (i: string) => string; theirs: (i: string) => string; prompt: (a: string) => string; language: (l: string) => string; profession: (p: string) => string }> = {
  en: { shared: (i) => `I noticed we both enjoy ${i}. What do you like most about it?`, theirs: (i) => `I saw you're into ${i}. How did you get started?`, prompt: (a) => `Your answer "${a}" made me smile. What's the story behind it?`, language: (l) => `We both speak ${l}! Do you have a favourite word or phrase in it?`, profession: (p) => `You work in ${p}, that sounds interesting. What do you enjoy most about it?` },
  nl: { shared: (i) => `Ik zag dat we allebei van ${i} houden. Wat vind jij er het leukst aan?`, theirs: (i) => `Ik zag dat je van ${i} houdt. Hoe ben je daarmee begonnen?`, prompt: (a) => `Je antwoord "${a}" maakte me aan het lachen. Wat is het verhaal erachter?`, language: (l) => `We spreken allebei ${l}! Heb je een favoriet woord of zin?`, profession: (p) => `Je werkt in ${p}, dat klinkt interessant. Wat vind je er het leukst aan?` },
  fr: { shared: (i) => `J'ai remarqué qu'on aime tous les deux ${i}. Qu'est-ce que tu préfères là-dedans ?`, theirs: (i) => `J'ai vu que tu aimes ${i}. Comment as-tu commencé ?`, prompt: (a) => `Ta réponse « ${a} » m'a fait sourire. Quelle est l'histoire derrière ?`, language: (l) => `On parle tous les deux ${l} ! As-tu un mot ou une expression préférée ?`, profession: (p) => `Tu travailles dans ${p}, ça a l'air intéressant. Qu'est-ce que tu aimes le plus ?` },
  es: { shared: (i) => `Vi que a los dos nos gusta ${i}. ¿Qué es lo que más te gusta?`, theirs: (i) => `Vi que te gusta ${i}. ¿Cómo empezaste?`, prompt: (a) => `Tu respuesta "${a}" me hizo sonreír. ¿Cuál es la historia detrás?`, language: (l) => `¡Los dos hablamos ${l}! ¿Tienes una palabra o frase favorita?`, profession: (p) => `Trabajas en ${p}, suena interesante. ¿Qué es lo que más disfrutas?` },
  de: { shared: (i) => `Mir ist aufgefallen, dass wir beide ${i} mögen. Was gefällt dir daran am besten?`, theirs: (i) => `Ich habe gesehen, dass du ${i} magst. Wie bist du dazu gekommen?`, prompt: (a) => `Deine Antwort „${a}“ hat mich zum Lächeln gebracht. Was ist die Geschichte dahinter?`, language: (l) => `Wir sprechen beide ${l}! Hast du ein Lieblingswort oder einen Lieblingsausdruck?`, profession: (p) => `Du arbeitest im Bereich ${p}, das klingt spannend. Was gefällt dir daran am meisten?` },
  it: { shared: (i) => `Ho notato che a entrambi piace ${i}. Cosa ti piace di più?`, theirs: (i) => `Ho visto che ti piace ${i}. Come hai iniziato?`, prompt: (a) => `La tua risposta "${a}" mi ha fatto sorridere. Qual è la storia dietro?`, language: (l) => `Parliamo entrambi ${l}! Hai una parola o un'espressione preferita?`, profession: (p) => `Lavori in ${p}, sembra interessante. Cosa ti piace di più?` },
  pt: { shared: (i) => `Reparei que nós dois gostamos de ${i}. O que mais gostas?`, theirs: (i) => `Vi que gostas de ${i}. Como começaste?`, prompt: (a) => `A tua resposta "${a}" fez-me sorrir. Qual é a história por trás?`, language: (l) => `Os dois falamos ${l}! Tens uma palavra ou expressão favorita?`, profession: (p) => `Trabalhas em ${p}, parece interessante. O que mais gostas?` },
  tr: { shared: (i) => `İkimizin de ${i} sevdiğini fark ettim. En çok neyini seviyorsun?`, theirs: (i) => `${i} ile ilgilendiğini gördüm. Nasıl başladın?`, prompt: (a) => `"${a}" cevabın beni gülümsetti. Arkasındaki hikâye ne?`, language: (l) => `İkimiz de ${l} konuşuyoruz! Favori bir kelimen ya da ifaden var mı?`, profession: (p) => `${p} alanında çalışıyorsun, ilginç görünüyor. En çok neyini seviyorsun?` },
  ar: { shared: (i) => `لاحظت أن كلينا يحب ${i}. ما أكثر شيء يعجبك فيه؟`, theirs: (i) => `رأيت أنك تحب ${i}. كيف بدأت؟`, prompt: (a) => `إجابتك "${a}" أضحكتني. ما القصة وراءها؟`, language: (l) => `كلانا يتحدث ${l}! هل لديك كلمة أو عبارة مفضلة؟`, profession: (p) => `تعمل في ${p}، يبدو ذلك مثيراً للاهتمام. ما أكثر ما يعجبك فيه؟` },
};

/** Generic (ungrounded) conversation starters: they make no claim about the other person. */
const GENERIC_EN: Record<Style, string[]> = {
  natural: ['How is your week going so far?', 'What was the best part of your day?'],
  friendly: ['What is something that made you smile recently?', 'What does a perfect lazy Sunday look like for you?'],
  funny: ['Pineapple on pizza: yes or absolutely not?', 'What is the most useless talent you have?'],
  thoughtful: ['What is something you have been curious about lately?', 'What is a small thing that reliably improves your day?'],
  deep: ['What is something you are proud of that few people know about?', 'What does a meaningful life look like to you?'],
  travel: ['What is the best trip you have ever taken?', 'If you could book a flight anywhere tomorrow, where would you go?'],
  hobbies: ['What do you do when you have a completely free afternoon?', 'Is there a hobby you have always wanted to try?'],
  lifestyle: ['Are you a morning person or a night owl?', 'What does a typical weekend look like for you?'],
  relationship: ['What does a good partnership mean to you?', 'What is one thing that makes you feel truly appreciated?'],
  first_date: ['What would your ideal relaxed first meet-up look like?', 'Coffee, a walk, or something more adventurous?'],
  personality: ['Would your friends describe you as the planner or the spontaneous one?', 'What is your most unpopular harmless opinion?'],
  light_romantic: ['What is a small romantic gesture you appreciate?', 'What is your idea of a perfect evening with someone you like?'],
};

export function fallbackIcebreakers(facts: Fact[], style: Style, lang: string, label: (slug: string) => string): Suggestion[] {
  const t = T[(lang in T ? lang : 'en') as Lang];
  const out: Suggestion[] = [];
  for (const f of facts.filter((x) => x.type === 'shared_interest')) out.push({ text: t.shared(label(f.value)), facts: [f.id] });
  for (const f of facts.filter((x) => x.type === 'their_prompt')) out.push({ text: t.prompt(f.extra ?? f.value), facts: [f.id] });
  for (const f of facts.filter((x) => x.type === 'shared_language')) out.push({ text: t.language(f.value), facts: [f.id] });
  for (const f of facts.filter((x) => x.type === 'their_interest')) out.push({ text: t.theirs(label(f.value)), facts: [f.id] });
  for (const f of facts.filter((x) => x.type === 'their_profession')) out.push({ text: t.profession(f.value), facts: [f.id] });
  if (out.length < 3) {
    for (const g of GENERIC_EN[style]) { if (out.length >= 3) break; out.push({ text: g, facts: [], generic: true }); }
  }
  return out.slice(0, 3);
}
