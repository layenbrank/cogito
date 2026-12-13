use std::sync::Arc;

use actix_web::{HttpRequest, HttpResponse, Result, web};
use uuid::Uuid;

use crate::databases::database::Storage;
use crate::filters::exception::Exception;
use crate::guards::platform::PlatformScope;
use crate::guards::session::Session;
use crate::interceptors::envelope::Envelope;
use crate::services::console::error::ConsoleError;
use crate::services::console::schema::PreferenceP;
use crate::services::console::service::ConsoleService;

pub struct ConsoleController;

impl ConsoleController {
    pub async fn summary(db: web::Data<Arc<Storage>>) -> Result<HttpResponse> {
        let scope = PlatformScope::open(&db).await.map_err(db_error)?;
        let result = ConsoleService::summary(&scope).await;
        platform_read(scope, result, |item| {
            Envelope::success(item, "获取概览成功").transform()
        })
        .await
    }

    pub async fn to_read(db: web::Data<Arc<Storage>>, http: HttpRequest) -> Result<HttpResponse> {
        let actor = actor(&http)?;
        let scope = PlatformScope::open(&db).await.map_err(db_error)?;
        let result = ConsoleService::to_read(&scope, actor).await;
        platform_read(scope, result, |item| {
            Envelope::success(item, "获取控制台偏好成功").transform()
        })
        .await
    }

    pub async fn to_update(
        db: web::Data<Arc<Storage>>,
        http: HttpRequest,
        body: web::Json<PreferenceP>,
    ) -> Result<HttpResponse> {
        let actor = actor(&http)?;
        let scope = PlatformScope::open(&db).await.map_err(db_error)?;
        let result = ConsoleService::to_update(&scope, actor, body.into_inner()).await;
        platform_write(scope, result, |item| {
            Envelope::success(item, "更新控制台偏好成功").transform()
        })
        .await
    }
}

async fn platform_read<T, F>(
    scope: PlatformScope,
    result: std::result::Result<T, ConsoleError>,
    ok: F,
) -> Result<HttpResponse>
where
    F: FnOnce(T) -> Result<HttpResponse>,
{
    match result {
        Ok(data) => {
            scope.rollback().await.map_err(db_error)?;
            ok(data)
        }
        Err(err) => {
            if let Err(e) = scope.rollback().await {
                tracing::warn!(error = %e, "平台作用域回滚失败");
            }
            Exception::from(err).transform()
        }
    }
}

async fn platform_write<T, F>(
    scope: PlatformScope,
    result: std::result::Result<T, ConsoleError>,
    ok: F,
) -> Result<HttpResponse>
where
    F: FnOnce(T) -> Result<HttpResponse>,
{
    match result {
        Ok(data) => {
            scope.commit().await.map_err(db_error)?;
            ok(data)
        }
        Err(err) => {
            if let Err(e) = scope.rollback().await {
                tracing::warn!(error = %e, "平台作用域回滚失败");
            }
            Exception::from(err).transform()
        }
    }
}

fn actor(http: &HttpRequest) -> Result<Uuid, Exception> {
    let session = Session::of(http).ok_or_else(|| Exception::unauthorized("用户未登录"))?;
    Ok(session.user_id().as_uuid())
}

fn db_error(err: sea_orm::DbErr) -> Exception {
    Exception::database(err)
}
