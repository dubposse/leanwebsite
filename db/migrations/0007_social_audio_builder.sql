-- Migration 0007: register the Social Audio builder.

INSERT INTO builders (slug, name, description, active) VALUES
  ('social-audio', 'Social Audio', 'Builder für individuelle Musik-Loops', true)
ON CONFLICT (slug) DO NOTHING;
