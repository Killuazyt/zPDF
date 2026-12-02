using System.Windows;

namespace ZPdf;

public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        new ReaderWindow(e.Args.FirstOrDefault()).Show();
    }
}
