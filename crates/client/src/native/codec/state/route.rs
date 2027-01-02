//! 受检的一次等待和一次返回。入参供目标按钮显示，只有目标动作声明返回值。
use super::*;

const WAIT: u8 = 64;
const OPEN_RESULT: u8 = 65;
const CONFIRMED: u8 = 66;
const RESULT_READ: u8 = 67;
const RESULT_FIELD: u8 = 68;
const FINISH_ROUTE: u8 = 69;

impl<'a> Writer<'a> {
    fn route_text(&mut self, tag: u8, text: &'a Text, remaining: &mut usize) -> Result<()> {
        self.literal(tag, text, remaining)?;
        if !has_label(&text.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(())
    }

    pub(in super::super) fn route_wait(&mut self, r: &'a RouteWait) -> Result<()> {
        let mut left = MAX.text_bytes;
        self.op(STATE, r.state)?;
        self.literal(INITIAL, &r.initial, &mut left)?;
        self.op(BUTTON, r.button)?;
        self.caption(&r.label, &mut left)?;
        self.op(EVENT, r.event)?;
        self.op(WAIT, r.wait)?;
        self.op(OPEN_RESULT, r.navigation)?;
        self.code.extend(r.target.to_le_bytes());
        self.route_text(ARGUMENT, &r.argument, &mut left)?;
        self.route_text(VALUE, &r.value, &mut left)?;
        self.op(CONFIRMED, r.confirmed)?;
        self.route_text(RESULT_READ, &r.result_read, &mut left)?;
        self.op(UPDATE, r.update)?;
        self.op(STATE_READ, r.read)?;
        if r.target == 0 || self.refs.contains(&r.target) {
            return Err(Failure {
                reason: E::Navigation,
                page: 0,
                reference: Some(r.navigation),
            });
        }
        Ok(())
    }

    pub(in super::super) fn route_finish(&mut self, r: &'a RouteFinish) -> Result<()> {
        let mut left = MAX.text_bytes;
        self.route_text(PARAMETER, &r.parameter, &mut left)?;
        self.route_text(RESULT_FIELD, &r.result_field, &mut left)?;
        self.op(BUTTON, r.button)?;
        self.op(READ, r.read)?;
        self.op(EVENT, r.event)?;
        self.op(FINISH_ROUTE, r.finish)?;
        self.route_text(ARGUMENT, &r.argument, &mut left)?;
        if r.argument.value != r.result_field.value {
            return Err(self.fail(E::Navigation));
        }
        self.literal(VALUE, &r.value, &mut left)
    }
}

impl<'a> Reader<'a> {
    // 调用处已核对指令。每个引用都按实际使用字节单独计费，包括复用的字符串。
    fn route_text(&mut self, remaining: &mut usize) -> Result<Label<'a>> {
        let value = self.string(false)?;
        charge(remaining, value).map_err(|e| self.fail(e))?;
        if !has_label(value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(Label {
            reference: self.reference,
            value,
        })
    }

    pub(in super::super) fn route_wait(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        next: Option<u32>,
    ) -> Result<RouteWait<Label<'a>>> {
        let cap = host.capabilities;
        let mut left = MAX.text_bytes.min(host.limits.text_bytes);
        self.require(&mut required.state, cap.state)?;
        let state = self.reference;
        let initial = self.literal(INITIAL, &mut left)?;
        let button = self.expect(BUTTON)?;
        self.require(&mut required.button, cap.button)?;
        let label = self.caption(&mut left)?;
        self.require(&mut required.text, cap.text)?;
        let event = self.expect(EVENT)?;
        let wait = self.expect(WAIT)?;
        self.require(
            &mut required.route_result,
            host.target == Target::MacOs && cap.route_result,
        )?;
        let navigation = self.expect(OPEN_RESULT)?;
        self.require(&mut required.navigate, cap.navigate)?;
        let target = self.id()?;
        if Some(target) != next {
            return Err(self.fail(E::Navigation));
        }
        self.expect(ARGUMENT)?;
        self.require(&mut required.parameter, cap.parameter)?;
        let argument = self.route_text(&mut left)?;
        self.expect(VALUE)?;
        let value = self.route_text(&mut left)?;
        let confirmed = self.expect(CONFIRMED)?;
        self.expect(RESULT_READ)?;
        let result_read = self.route_text(&mut left)?;
        let update = self.expect(UPDATE)?;
        let read = self.expect(STATE_READ)?;
        Ok(RouteWait {
            state,
            initial,
            button,
            label,
            event,
            wait,
            navigation,
            target,
            argument,
            value,
            confirmed,
            result_read,
            update,
            read,
        })
    }

    pub(in super::super) fn route_finish(
        &mut self,
        host: &Host,
        expected_parameter: &str,
        expected_field: &str,
    ) -> Result<RouteFinish<Label<'a>>> {
        let mut left = MAX.text_bytes.min(host.limits.text_bytes);
        let parameter = self.route_text(&mut left)?;
        if parameter.value != expected_parameter {
            return Err(self.fail(E::Navigation));
        }
        self.expect(RESULT_FIELD)?;
        let result_field = self.route_text(&mut left)?;
        if result_field.value != expected_field {
            return Err(self.fail(E::Navigation));
        }
        let button = self.expect(BUTTON)?;
        let read = self.expect(READ)?;
        let event = self.expect(EVENT)?;
        let finish = self.expect(FINISH_ROUTE)?;
        self.expect(ARGUMENT)?;
        let argument = self.route_text(&mut left)?;
        if argument.value != result_field.value {
            return Err(self.fail(E::Navigation));
        }
        let value = self.literal(VALUE, &mut left)?;
        Ok(RouteFinish {
            parameter,
            result_field,
            button,
            read,
            event,
            finish,
            argument,
            value,
        })
    }
}
