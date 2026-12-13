use actix_web::web;

use crate::guards::auth::Auth;
use crate::services::user::controller::UserController;

pub struct UserModule;

impl UserModule {
    pub fn configure(cfg: &mut web::ServiceConfig) {
        cfg.service(
            web::scope("/users")
                .wrap(Auth::admin())
                .route("", web::get().to(UserController::to_read))
                .route("", web::post().to(UserController::to_write))
                .route("/{id}", web::get().to(UserController::to_read))
                .route("/{id}", web::put().to(UserController::to_update))
                .route("/{id}", web::delete().to(UserController::to_remove))
                // 所属租户联查：须注册在 /{id} 同级更具体路径（actix 按 resource 匹配）
                .route("/{id}/tenants", web::get().to(UserController::tenants)),
        );
    }
}
