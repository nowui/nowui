namespace NowUI.Windows;

// 内容回到原值也不能复用旧确认。保存和关闭各自只接受本次票据。
public sealed class Edit
{
    internal Edit() { }
}

public sealed class CloseRequest
{
    internal CloseRequest() { }
}

internal sealed class CloseGate
{
    private Edit? edit;
    private bool inputDirty;
    private CloseRequest? pending;

    public bool Dirty => edit != null || inputDirty;

    // 只影响本页。新的组字或确认值会使旧的关闭决定失效。
    public void InputChanged(bool dirty)
    {
        inputDirty = dirty;
        pending = null;
    }

    public Edit Changed()
    {
        pending = null;
        return edit = new Edit();
    }

    public bool Saved(Edit original)
    {
        if (edit == null || original != edit) return false;
        edit = null;
        pending = null;
        return true;
    }

    public CloseRequest? Begin()
    {
        if (!Dirty || pending != null) return null;
        return pending = new CloseRequest();
    }

    public bool Resolve(CloseRequest request)
    {
        if (pending == null || request != pending) return false;
        pending = null;
        return true;
    }
}
