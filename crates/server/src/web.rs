//! 自动携带凭据的同源 Web 入口。宿主负责 HTTPS 终止、来源登记和实时批准。
//! 只检查本次请求头和实际路由，不读取正文、Cookie 或业务身份。
use super::http::header;
use hyper::{Method, Request, Uri};
use nowui_runtime::security::{
    Error, Result,
    authentication::{Approval, Protection, VerifiedRequest, selected_source},
};
use std::time::SystemTime;

pub struct WebOrigin {
    origin: String,
    approved: Approval,
}

impl WebOrigin {
    /// 从受信来源登记取得规范 HTTPS 来源与其对应的批准快照。禁止从请求反推。
    pub fn bind(origin: &str, approved: Approval) -> Result<Self> {
        validate_origin(origin)?;
        if approved.origin.is_nil() || approved.expires_at <= SystemTime::now() {
            return Err(Error::Rejected);
        }
        Ok(Self {
            origin: origin.into(),
            approved,
        })
    }

    /// 会话操作和业务操作共用来源核验，宿主还须另核持有证明、用途及当前任职。
    pub fn check<B>(&self, request: &Request<B>, current: &Approval) -> Result<()> {
        if current != &self.approved || current.expires_at <= SystemTime::now() {
            return Err(Error::Rejected);
        }
        check_request(request, &self.origin, &current.build_id)
    }

    /// 只为完整选用且单独获准匿名进入的认证操作出具请求证明。
    pub fn authentication<B>(
        &self,
        request: &Request<B>,
        current: &Approval,
        deadline: SystemTime,
    ) -> Result<VerifiedRequest> {
        self.check(request, current)?;
        selected_source(current)?;
        let path = request
            .uri()
            .path()
            .strip_prefix("/api/")
            .ok_or(Error::Rejected)?;
        let roots = current.roots;
        let operation = [roots.password, roots.send_code, roots.sms]
            .into_iter()
            .flatten()
            .find(|id| id.to_string() == path)
            .ok_or(Error::Rejected)?;
        if !current.anonymous.contains(&operation) || deadline <= SystemTime::now() {
            return Err(Error::Rejected);
        }
        Ok(VerifiedRequest {
            operation,
            scope: current.scope,
            build_id: current.build_id,
            revision: current.revision,
            origin: current.origin,
            expires_at: deadline.min(current.expires_at),
            protection: Protection::Automatic {
                csrf_verified: true,
            },
        })
    }
}

fn validate_origin(origin: &str) -> Result<()> {
    let uri = origin.parse::<Uri>().map_err(|_| Error::InvalidInput)?;
    let host = uri.authority().ok_or(Error::InvalidInput)?;
    let name = host.host();
    let canonical = match host.port_u16() {
        Some(0) => return Err(Error::InvalidInput),
        None | Some(443) => format!("https://{name}"),
        Some(port) => format!("https://{name}:{port}"),
    };
    if name.is_empty()
        || name.contains('%')
        || name.bytes().any(|b| b.is_ascii_uppercase())
        || origin != canonical
    {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

fn check_request<B>(request: &Request<B>, origin: &str, build: &[u8; 64]) -> Result<()> {
    // 同时要求浏览器的来源、请求站点和自定义构建头。不信任代理转发的目标。
    let uri = request.uri();
    if request.method() != Method::POST
        || uri.scheme().is_some()
        || uri.authority().is_some()
        || uri.query().is_some()
        || !uri.path().starts_with('/')
        || header(request, "host") != origin.strip_prefix("https://")
        || header(request, "origin") != Some(origin)
        || header(request, "sec-fetch-site") != Some("same-origin")
        || header(request, "x-nowui-build").map(str::as_bytes) != Some(build)
        || !header(request, "content-type")
            .is_some_and(|value| value.eq_ignore_ascii_case("application/json"))
    {
        return Err(Error::Rejected);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_origin_requires_one_value_for_each_header() {
        let origin = "https://server.invalid:8443";
        let build = [b'c'; 64];
        let request = Request::post("/")
            .header("host", "server.invalid:8443")
            .header("origin", origin)
            .header("sec-fetch-site", "same-origin")
            .header("x-nowui-build", build.as_slice())
            .header("content-type", "application/json")
            .body(())
            .unwrap();
        assert!(validate_origin(origin).is_ok());
        assert!(check_request(&request, origin, &build).is_ok());
        for name in request.headers().keys() {
            let mut changed = request.clone();
            let value = changed.headers_mut().remove(name).unwrap();
            assert!(check_request(&changed, origin, &build).is_err());
            changed.headers_mut().append(name, value.clone());
            changed.headers_mut().append(name, value);
            assert!(check_request(&changed, origin, &build).is_err());
        }
    }
}
