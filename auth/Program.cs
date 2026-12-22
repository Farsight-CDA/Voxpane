using Farsight.Common;
using Farsight.Common.Hosting;
using Voxpane.Auth;

var builder = WebApplication.CreateBuilder(args);
builder.AddFarsightConfiguration(typeof(App).Assembly)
    .AddFarsightApi()
    .AddApplication<Startup>();

App.ConfigureServices(builder);
builder.AddFarsightInstrumentation(
    "Voxpane.Auth",
    builder.Configuration["Instrumentation:MetricsListenUrl"],
    builder.Configuration["Instrumentation:LogsOTLPUrl"]
);

var app = builder.Build();
App.Configure(app);
return await app.RunFarsightAsync();
