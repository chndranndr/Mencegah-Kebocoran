mod catalog;
mod entries;
mod ingest;
mod reports;

use axum::{
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use chrono::{DateTime, NaiveDate, Utc};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use mk_domain::*;
use mk_storage::*;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgPool;
use std::{collections::HashMap, env, sync::Arc};
use tower_http::cors::CorsLayer;
use uuid::Uuid;
use zeroize::Zeroizing;

#[derive(Clone)]
struct App {
    pool: PgPool,
    secret: Arc<Zeroizing<String>>,
}
#[derive(Serialize, Deserialize)]
struct Claims {
    sub: Uuid,
    exp: i64,
}
struct Error(u16, &'static str);
type Result<T> = std::result::Result<T, Error>;
type Reply = Result<Response>;
const BAD: Error = Error(400, "VALIDATION_ERROR");
const AUTH: Error = Error(401, "UNAUTHORIZED");
const INTERNAL: Error = Error(500, "INTERNAL_ERROR");
impl From<DomainError> for Error {
    fn from(e: DomainError) -> Self {
        match e {
            DomainError::NotFound(_) => Error(404, "NOT_FOUND"),
            DomainError::Conflict(_) => Error(409, "CONFLICT"),
            DomainError::Unauthorized(_) => AUTH,
            DomainError::InvalidPassword(_) => Error(422, "INVALID_PASSWORD"),
            DomainError::InvalidFormat(_) => Error(400, "INVALID_FORMAT"),
            DomainError::Overflow => Error(400, "ARITHMETIC_OVERFLOW"),
            DomainError::CurrencyMismatch => Error(400, "CURRENCY_MISMATCH"),
            DomainError::Internal(_) => INTERNAL,
            DomainError::Validation(_) => BAD,
        }
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.0).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status,Json(json!({"error":{"code":self.1,"message":status.canonical_reason().unwrap_or("Request failed")}}))).into_response()
    }
}
fn ok(v: Value) -> Reply {
    Ok(Json(v).into_response())
}
fn created(v: Value) -> Reply {
    Ok((StatusCode::CREATED, Json(v)).into_response())
}
fn empty() -> Reply {
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn field<T: DeserializeOwned>(v: &Value, k: &str) -> Result<T> {
    serde_json::from_value(v[k].clone()).map_err(|_| BAD)
}
fn patch<T: DeserializeOwned>(v: &Value, k: &str) -> Result<PatchField<T>> {
    match v.get(k) {
        None => Ok(PatchField::Missing),
        Some(Value::Null) => Ok(PatchField::Null),
        Some(_) => Ok(PatchField::Value(field(v, k)?)),
    }
}
fn money(v: &Value) -> Result<Decimal> {
    money_decimal_str::deserialize(v).map_err(|_| BAD)
}
fn dto<T: Serialize>(x: T) -> Value {
    let mut v = json!(x);
    if let Some(obj) = v.as_object_mut() {
        obj.remove("user_id");
    }
    v
}
async fn health(State(app): State<App>) -> Reply {
    health_check(&app.pool)
        .await
        .map_err(|_| Error(503, "SERVICE_UNAVAILABLE"))?;
    ok(json!({"status":"ok","db":"ok"}))
}
async fn authorize(State(app): State<App>, mut req: Request, next: Next) -> Reply {
    let token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .ok_or(AUTH)?;
    let mut validation = Validation::new(Algorithm::HS256);
    validation.leeway = 0;
    let claims = decode::<Claims>(
        token,
        &DecodingKey::from_secret(app.secret.as_bytes()),
        &validation,
    )
    .map_err(|_| AUTH)?
    .claims;
    req.extensions_mut().insert(claims.sub);
    Ok(next.run(req).await)
}
#[derive(Deserialize)]
struct Credentials {
    email: String,
    password: String,
    closing_day: Option<u8>,
    default_currency: Option<Currency>,
}
async fn authenticate(
    State(app): State<App>,
    uri: axum::http::Uri,
    Json(input): Json<Credentials>,
) -> Reply {
    let email = input.email.trim().to_lowercase();
    let password = Zeroizing::new(input.password);
    if !email.split_once('@').is_some_and(|(a, b)| {
        !a.is_empty()
            && b.contains('.')
            && !b.contains('@')
            && !b.starts_with('.')
            && !b.ends_with('.')
    }) || email.contains(char::is_whitespace)
        || email.len() > 254
        || !(8..=128).contains(&password.chars().count())
    {
        return Err(BAD);
    }
    let users = UserRepo::new(app.pool);
    let register = uri.path().ends_with("/register");
    let user = if register {
        let password_hash = tokio::task::spawn_blocking(move || hash_password(&password))
            .await
            .map_err(|_| INTERNAL)??;
        users
            .create_with_starter_categories(CreateUserInput {
                email,
                password_hash,
                closing_day: input.closing_day.unwrap_or(1),
                default_currency: input.default_currency.unwrap_or(Currency::Idr),
            })
            .await?
    } else {
        let record = users.find_auth_by_email(&email).await?.ok_or(AUTH)?;
        let hash = record.password_hash;
        if !tokio::task::spawn_blocking(move || verify_password(&password, &hash))
            .await
            .map_err(|_| INTERNAL)??
        {
            return Err(AUTH);
        }
        record.user
    };
    let token = encode(
        &Header::default(),
        &Claims {
            sub: user.id,
            exp: Utc::now().timestamp() + 86400,
        },
        &EncodingKey::from_secret(app.secret.as_bytes()),
    )
    .map_err(|_| INTERNAL)?;
    let v = json!({"user":user,"token":token});
    if register {
        created(v)
    } else {
        ok(v)
    }
}
async fn me(State(app): State<App>, Extension(u): Extension<Uuid>) -> Reply {
    ok(json!({"user":UserRepo::new(app.pool).find_by_id(u).await?}))
}
async fn profile(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let input = UpdateUserProfileInput {
        closing_day: field(&v, "closing_day")?,
        default_currency: field(&v, "default_currency")?,
    };
    ok(json!({"user":UserRepo::new(app.pool).update_profile(u,input).await?}))
}
#[tokio::main]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let secret = Zeroizing::new(env::var("JWT_SECRET")?);
    if secret.len() < 32 {
        return Err("JWT_SECRET must contain at least 32 bytes".into());
    }
    let pool = connect_pool(&env::var("DATABASE_URL")?, 16).await?;
    run_migrations(&pool).await?;
    let app = App {
        pool,
        secret: Arc::new(secret),
    };
    let origins = env::var("CORS_ALLOWED_ORIGINS")
        .unwrap_or_else(|_| "http://localhost:3000".into())
        .split(',')
        .map(|s| s.trim().parse())
        .collect::<std::result::Result<Vec<axum::http::HeaderValue>, _>>()?;
    let cors = CorsLayer::new()
        .allow_origin(origins)
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ]);
    let routes = Router::new()
        .route("/api/me", get(me).patch(profile))
        .merge(catalog::routes())
        .merge(entries::routes())
        .merge(reports::routes())
        .merge(ingest::routes())
        .route_layer(middleware::from_fn_with_state(app.clone(), authorize))
        .route("/health", get(health))
        .route("/api/auth/register", post(authenticate))
        .route("/api/auth/login", post(authenticate))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .layer(middleware::map_response(|r: Response| async move {
            if r.status().is_client_error()
                && !r
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .is_some_and(|h| h == "application/json")
            {
                BAD.into_response()
            } else {
                r
            }
        }))
        .layer(cors)
        .with_state(app);
    let listener = tokio::net::TcpListener::bind(
        env::var("API_BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into()),
    )
    .await?;
    axum::serve(listener, routes).await?;
    Ok(())
}
