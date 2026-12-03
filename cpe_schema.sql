-- ============================================================================
-- Esquema de Base de Datos Dedicada para el Servicio Estándar CPE (s7_cpe)
-- Ejecutar conectado a la base de datos `s7_cpe` (CREATE DATABASE s7_cpe;)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Suscriptores / Sistemas clientes del servicio (ej. S7 ERP, sistemas externos)
CREATE TABLE IF NOT EXISTS cpe_api_clients (
  client_id       BIGSERIAL PRIMARY KEY,
  name            VARCHAR(150) NOT NULL,
  api_key_prefix  VARCHAR(16) NOT NULL,
  api_key_hash    VARCHAR(64) NOT NULL UNIQUE,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW()
);

-- 2. Emisores (Empresas / RUCs registrados por cada cliente API)
CREATE TABLE IF NOT EXISTS cpe_issuers (
  issuer_id            BIGSERIAL PRIMARY KEY,
  client_id            BIGINT NOT NULL REFERENCES cpe_api_clients(client_id) ON DELETE CASCADE,
  ruc                  VARCHAR(11) NOT NULL,
  razon_social         VARCHAR(250) NOT NULL,
  nombre_comercial     VARCHAR(250),
  ubigeo               VARCHAR(6),
  departamento         VARCHAR(100),
  provincia            VARCHAR(100),
  distrito             VARCHAR(100),
  direccion            VARCHAR(300) NOT NULL,
  codigo_pais          VARCHAR(2) NOT NULL DEFAULT 'PE',
  cod_local            VARCHAR(4) NOT NULL DEFAULT '0000',
  environment          VARCHAR(15) NOT NULL DEFAULT 'beta' CHECK (environment IN ('beta', 'production')),
  sol_user             VARCHAR(100) NOT NULL,
  sol_password         VARCHAR(200) NOT NULL,
  certificate_base64   TEXT NOT NULL,
  certificate_password VARCHAR(200) NOT NULL,
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_cpe_issuers_client_ruc UNIQUE (client_id, ruc)
);

-- 3. Comprobantes Electrónicos (XML firmado, CDR XML, Hash, Estado SUNAT)
CREATE TABLE IF NOT EXISTS cpe_documents (
  document_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id            BIGINT NOT NULL REFERENCES cpe_api_clients(client_id),
  issuer_id            BIGINT REFERENCES cpe_issuers(issuer_id),
  issuer_ruc           VARCHAR(11) NOT NULL,
  doc_type             VARCHAR(2) NOT NULL CHECK (doc_type IN ('01', '03', '07', '08')),
  operation_type       VARCHAR(4) NOT NULL DEFAULT '0101',
  serie                VARCHAR(4) NOT NULL,
  correlativo          VARCHAR(8) NOT NULL,
  document_number      VARCHAR(13) NOT NULL, -- ej. F001-00000001
  environment          VARCHAR(15) NOT NULL CHECK (environment IN ('beta', 'production')),
  issue_date           DATE NOT NULL,
  currency             VARCHAR(3) NOT NULL DEFAULT 'PEN',
  total_amount         NUMERIC(14, 2) NOT NULL DEFAULT 0,
  customer_doc_type    VARCHAR(2) NOT NULL,
  customer_doc_number  VARCHAR(20) NOT NULL,
  customer_name        VARCHAR(250) NOT NULL,
  status               VARCHAR(25) NOT NULL DEFAULT 'PENDING'
                       CHECK (status IN ('PENDING', 'ACCEPTED', 'ACCEPTED_WITH_OBS', 'REJECTED', 'ERROR')),
  sunat_code           VARCHAR(20),
  sunat_description    TEXT,
  sunat_notes          JSONB NOT NULL DEFAULT '[]'::jsonb,
  hash                 VARCHAR(120),
  xml_request          TEXT,
  xml_response         TEXT,
  request_zip_path     TEXT,
  cdr_zip_path         TEXT,
  request_payload      JSONB NOT NULL,
  created_at           TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  sent_at              TIMESTAMP WITHOUT TIME ZONE,
  CONSTRAINT uq_cpe_documents_unique UNIQUE (issuer_ruc, doc_type, serie, correlativo, environment)
);

CREATE INDEX IF NOT EXISTS idx_cpe_documents_client_date
  ON cpe_documents (client_id, issue_date DESC);

CREATE INDEX IF NOT EXISTS idx_cpe_documents_ruc_number
  ON cpe_documents (issuer_ruc, document_number);

-- 4. Historial de intentos / errores SOAP ante SUNAT
CREATE TABLE IF NOT EXISTS cpe_attempts (
  attempt_id     BIGSERIAL PRIMARY KEY,
  document_id    UUID NOT NULL REFERENCES cpe_documents(document_id) ON DELETE CASCADE,
  http_status    INTEGER,
  sunat_code     VARCHAR(20),
  error_message  TEXT,
  created_at     TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cpe_attempts_doc
  ON cpe_attempts (document_id, created_at DESC);
