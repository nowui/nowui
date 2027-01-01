//! 只接收可精确还原求值顺序的布尔选项与点击绑定。
use super::{Page, inside};
use nowui_ir::{
    SourceSpan,
    client::{Attribute, AttributeValue, Button, NamedAction, Property},
};

fn positions(property: &Property, container: &SourceSpan) -> bool {
    inside(container, &property.span)
        && inside(&property.span, &property.name_span)
        && inside(&property.span, &property.value_span)
        && property.name_span.end <= property.value_span.start
}

fn option(property: &Property) -> bool {
    matches!(property.name.as_str(), "disabled" | "loading")
        && matches!(property.value, AttributeValue::Boolean(_))
}

pub(super) fn valid_action(page: &Page, button: &Button) -> bool {
    let Some(named) = &button.named else {
        return inside(&button.handler_span, &button.navigation.span);
    };
    inside(&page.setup_span, &named.options_span)
        && inside(&page.setup_span, &named.initializer_span)
        && inside(&page.setup_span, &named.action_span)
        && named.options_span.end <= named.initializer_span.start
        && named.initializer_span.end <= named.action_span.start
        && named.action_span.end <= page.render_span.start
        && inside(&named.action_span, &named.action_name_span)
        && inside(&named.action_span, &button.navigation.span)
        && named.action_name_span.end <= button.navigation.span.start
        && attributes(button, named)
}

fn attributes(button: &Button, named: &NamedAction) -> bool {
    let [
        Attribute::Spread {
            span,
            value_span,
            dynamic: false,
            properties,
        },
        overrides @ ..,
        Attribute::Property(click),
    ] = named.attributes.as_slice()
    else {
        return false;
    };
    if !inside(&button.span, span)
        || !inside(span, value_span)
        || span.start < button.tag_span.end
        || !(1..=2).contains(&properties.len())
        || overrides.len() > 2
        || click.name != "onClick"
        || click.span != button.click_span
        || click.value_span != button.handler_span
        || !positions(click, &button.span)
        || click.overridden_by.is_some()
        || !matches!(click.value, AttributeValue::Binding(_))
    {
        return false;
    }

    // 先从 JSX 的显式属性取得实际覆盖位置，再回到 setup 的原始对象逐项核对。
    let mut end = span.end;
    let mut explicit = std::collections::HashMap::new();
    for attr in overrides {
        let Attribute::Property(p) = attr else {
            return false;
        };
        if !option(p)
            || !positions(p, &button.span)
            || p.span.start < end
            || p.overridden_by.is_some()
            || explicit.insert(&p.name, &p.name_span).is_some()
        {
            return false;
        }
        end = p.span.end;
    }
    if end > click.span.start {
        return false;
    }
    let mut previous = None;
    end = named.initializer_span.start;
    for attr in properties {
        let Attribute::Property(p) = attr else {
            return false;
        };
        if !option(p)
            || !positions(p, &named.initializer_span)
            || p.span.start < end
            || previous == Some(&p.name)
            || p.overridden_by.as_ref() != explicit.get(&p.name).copied()
        {
            return false;
        }
        previous = Some(&p.name);
        end = p.span.end;
    }
    true
}
