-- Only the bootstrap admin can create databases. The application owns its schema.
\getenv app_password APP_PASSWORD
CREATE ROLE mk LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER DATABASE mk OWNER TO mk;
