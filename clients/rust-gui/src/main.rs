use clap::Parser;
use z_term_gui::app::ZTermGuiApp;
use z_term_gui::config::GuiConfig;

#[derive(Parser, Debug)]
#[command(name = "z-term-gui", about = "Native GPU-accelerated desktop client for z-term")]
struct CliArgs {
    /// z-term backend HTTP/HTTPS base URL
    #[arg(long, env = "ZTERM_URL")]
    url: Option<String>,

    /// Optional ZTERM_TOKEN for authentication
    #[arg(long, env = "ZTERM_TOKEN")]
    token: Option<String>,
}

fn main() -> eframe::Result<()> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let args = CliArgs::parse();
    let config = GuiConfig::load();

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let rt_handle = rt.handle().clone();

    let native_options = eframe::NativeOptions {
        viewport: eframe::egui::ViewportBuilder::default()
            .with_inner_size([1180.0, 760.0])
            .with_min_inner_size([480.0, 320.0])
            .with_title("z-term"),
        ..Default::default()
    };

    eframe::run_native(
        "z-term",
        native_options,
        Box::new(move |cc| {
            Ok(Box::new(ZTermGuiApp::new(
                cc,
                rt_handle,
                config,
                args.url,
                args.token,
            )))
        }),
    )
}
