-- 0008_seed_reference_data: interests, questionnaire, defaults. Idempotent.
-- NOTE: only English labels are seeded in the database. Localised labels for the other launch
-- languages ship in the app string catalogs keyed by slug (interest.<slug>) so translators work in one place.

insert into public.interests (slug, category, labels) values
  ('photography','hobby','{"en":"Photography"}'), ('cooking','hobby','{"en":"Cooking"}'),
  ('reading','hobby','{"en":"Reading"}'),         ('gardening','hobby','{"en":"Gardening"}'),
  ('painting','hobby','{"en":"Painting & drawing"}'), ('writing','hobby','{"en":"Writing"}'),
  ('hiking','activity','{"en":"Hiking"}'),        ('cycling','activity','{"en":"Cycling"}'),
  ('yoga','activity','{"en":"Yoga"}'),            ('gym','activity','{"en":"Gym & fitness"}'),
  ('dancing','activity','{"en":"Dancing"}'),      ('volunteering','activity','{"en":"Volunteering"}'),
  ('movies','entertainment','{"en":"Movies"}'),   ('music','entertainment','{"en":"Music"}'),
  ('gaming','entertainment','{"en":"Gaming"}'),   ('podcasts','entertainment','{"en":"Podcasts"}'),
  ('football','sport','{"en":"Football"}'),       ('basketball','sport','{"en":"Basketball"}'),
  ('swimming','sport','{"en":"Swimming"}'),       ('running','sport','{"en":"Running"}'),
  ('travel','travel','{"en":"Travel"}'),          ('road_trips','travel','{"en":"Road trips"}'),
  ('camping','travel','{"en":"Camping"}'),        ('city_breaks','travel','{"en":"City breaks"}'),
  ('street_food','food','{"en":"Street food"}'),  ('baking','food','{"en":"Baking"}'),
  ('coffee','food','{"en":"Coffee"}'),            ('fine_dining','food','{"en":"Fine dining"}'),
  ('museums','culture','{"en":"Museums & galleries"}'), ('theatre','culture','{"en":"Theatre"}'),
  ('languages','culture','{"en":"Learning languages"}'), ('history','intellectual','{"en":"History"}'),
  ('science','intellectual','{"en":"Science"}'),  ('technology','intellectual','{"en":"Technology"}'),
  ('philosophy','intellectual','{"en":"Philosophy"}'), ('entrepreneurship','intellectual','{"en":"Entrepreneurship"}')
on conflict (slug) do nothing;

-- Questionnaire v1: 5-point agreement scale. Weights are relative importance within the dimension.
insert into public.personality_questions (key, version, dimension, answer_type, prompt, weight) values
  ('comm_direct',        1, 'communication', 'scale5', '{"en":"I prefer direct, honest conversations even when they are uncomfortable."}', 1.0),
  ('comm_daily_contact', 1, 'communication', 'scale5', '{"en":"I like to stay in touch with someone every day."}', 1.0),
  ('comm_deep_talk',     1, 'communication', 'scale5', '{"en":"I enjoy long conversations about meaningful topics."}', 1.0),
  ('social_crowds',      1, 'social',        'scale5', '{"en":"I recharge best around other people."}', 1.0),
  ('social_planning',    1, 'social',        'scale5', '{"en":"I prefer to plan outings in advance."}', 0.8),
  ('life_routine',       1, 'lifestyle',     'scale5', '{"en":"I like having a steady daily routine."}', 1.0),
  ('life_early_riser',   1, 'lifestyle',     'scale5', '{"en":"I am an early riser."}', 0.6),
  ('life_homebody',      1, 'lifestyle',     'scale5', '{"en":"I would rather spend an evening at home than go out."}', 0.9),
  ('emo_expressive',     1, 'emotional',     'scale5', '{"en":"I openly share my feelings with a partner."}', 1.0),
  ('emo_space',          1, 'emotional',     'scale5', '{"en":"I need time alone to process difficult emotions."}', 0.9),
  ('habit_spontaneous',  1, 'habits',        'scale5', '{"en":"I enjoy spontaneous plans."}', 0.8),
  ('habit_tidy',         1, 'habits',        'scale5', '{"en":"I keep my living space very tidy."}', 0.6),
  ('rel_commitment',     1, 'relationship',  'scale5', '{"en":"I want a committed relationship within the next year."}', 1.5),
  ('rel_independence',   1, 'relationship',  'scale5', '{"en":"Keeping my own friends and hobbies is essential in a relationship."}', 1.0),
  ('asp_career',         1, 'aspirations',   'scale5', '{"en":"Career growth is one of my top priorities right now."}', 1.0),
  ('asp_family',         1, 'aspirations',   'scale5', '{"en":"Building a family is an important part of my future."}', 1.2),
  ('act_outdoors',       1, 'activities',    'scale5', '{"en":"I prefer outdoor activities to indoor ones."}', 1.0),
  ('act_culture',        1, 'activities',    'scale5', '{"en":"I enjoy cultural activities such as museums, concerts or theatre."}', 1.0)
on conflict (key, version) do nothing;

insert into public.system_config (key, value) values
  ('likes_per_day_free', '25'), ('likes_per_day_fair_use', '500'),
  ('ai_requests_per_day_free', '10'), ('ai_requests_per_day_premium', '60'), ('ai_requests_per_day_elite', '200'),
  ('video_max_duration_ms', '30000'), ('video_default_duration_ms', '20000'),
  ('min_compatibility_data_points', '4'), ('compat_cache_days', '30'), ('daily_connections_count', '8')
on conflict (key) do nothing;

insert into public.feature_flags (key, enabled, description) values
  ('video_calls', true, 'Voice and video calling between matches'),
  ('profile_stories', true, '24h stories'),
  ('interest_rooms', false, 'Interest-based rooms (launch after moderation tooling review)'),
  ('e2ee_chat', false, 'End-to-end encrypted chat (evaluated, not enabled in v1 — see docs/SECURITY.md)'),
  ('identity_document_verification', false, 'Document verification (requires provider contract + legal review)'),
  ('ai_conversation_assistant', true, 'AI icebreakers / reply suggestions')
on conflict (key) do nothing;

insert into public.ai_provider_settings (provider, enabled, priority, models) values
  ('anthropic', true, 10, '{"conversation":"configure-in-env","translation":"configure-in-env"}'),
  ('openai',    false, 20, '{"conversation":"configure-in-env"}'),
  ('rules',     true, 1000, '{}')            -- deterministic last-resort fallback; always available
on conflict (provider) do nothing;

-- Placeholder rows. legal_review_status stays 'not_reviewed' until counsel signs off per country.
insert into public.jurisdiction_rules (country_code, min_age, requires_id_verification, biometric_consent_required, notes) values
  ('NL',18,false,true,'GDPR/UAVG. Biometric data = special category (Art. 9): explicit consent.'),
  ('DE',18,false,true,'GDPR/BDSG. Explicit consent for biometrics.'),
  ('FR',18,false,true,'GDPR + CNIL guidance on biometrics.'),
  ('ES',18,false,true,'GDPR/LOPDGDD.'),
  ('IT',18,false,true,'GDPR/Garante guidance.'),
  ('PT',18,false,true,'GDPR.'),
  ('GB',18,false,true,'UK GDPR + Online Safety Act age-assurance duties: confirm with counsel.'),
  ('TR',18,false,true,'KVKK: explicit consent + cross-border transfer rules: confirm with counsel.'),
  ('US',18,false,true,'State laws vary (e.g. Illinois BIPA, Texas CUBI): confirm with counsel before enabling selfie verification per state.'),
  ('AE',18,false,true,'Confirm local regulation of online dating services with counsel.'),
  ('SA',18,false,true,'Confirm local regulation of online dating services with counsel.'),
  ('EG',18,false,true,'Confirm local regulation of online dating services with counsel.'),
  ('MA',18,false,true,'Confirm local regulation of online dating services with counsel.')
on conflict (country_code) do nothing;
