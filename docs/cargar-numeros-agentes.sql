-- ============================================================
-- Cargar los números de WhatsApp personal del equipo.
--
-- El "Hand off to" de las automatizaciones y el aviso de leads
-- llegan a ESTE número, no al chat del CRM: el equipo atiende
-- desde su celular.
--
-- Formato: internacional, con + y solo dígitos después
-- (el sistema lo normaliza: "+504 8953-3833" → "+50489533833").
--
-- Ejecutar en el SQL Editor de Supabase. Ojo: revisá los nombres
-- antes de correr — si un número no corresponde, no lo pongas.
-- ============================================================

UPDATE profiles SET phone = '+504XXXXXXXX' WHERE user_id = '42370254-1f0b-4d66-8a6a-ceea22fad35b'; -- Belizario Diaz
UPDATE profiles SET phone = '+504XXXXXXXX' WHERE user_id = '86b5f12b-a934-480b-82e2-33fd0e06bd20'; -- Gerson Martinez
UPDATE profiles SET phone = '+504XXXXXXXX' WHERE user_id = '75f510a6-d1eb-4fc1-bbbd-ace8fc9595dd'; -- Henry Rodriguez
UPDATE profiles SET phone = '+504XXXXXXXX' WHERE user_id = 'ef017260-290a-483d-b58d-211be52f1815'; -- Marcos Banegas
UPDATE profiles SET phone = '+504XXXXXXXX' WHERE user_id = '39f7a85e-8b61-46c1-b7d4-ae2ff348da48'; -- Mauricio Rodriguez (ya tiene +50489533833 = el número del negocio, BORRARLO)
UPDATE profiles SET phone = '+504XXXXXXXX' WHERE user_id = '459e451b-d1d5-415c-a485-ad3322388523'; -- Saod

-- Verificación:
SELECT full_name, account_role, phone FROM profiles
WHERE account_id = '38ec7407-0ba3-43b2-907c-77398c1f0f04'
ORDER BY full_name;
