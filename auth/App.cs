using FastEndpoints;
using System.Threading.RateLimiting;
using Voxpane.Auth.Endpoints;
using Voxpane.Auth.Services;

namespace Voxpane.Auth;

public static class App
{
    public static void ConfigureServices(WebApplicationBuilder builder)
    {
        builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = 16384);
        var webAuthn = WebAuthnService.Create(builder.Configuration.GetRequiredSection("WebAuthn"));
        if(webAuthn is null)
        {
            builder.Services.AddFastEndpoints(options => options.Filter = type => type == typeof(HealthEndpoint));
            return;
        }
        builder.Services.AddFastEndpoints();
        builder.Services.AddSingleton(webAuthn);
        builder.Services.AddHttpClient<OpenCodeService>(client => client.Timeout = TimeSpan.FromSeconds(5))
            .RemoveAllLoggers() // The redemption URL contains a single-use code.
            .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler
            {
                AllowAutoRedirect = false,
                UseProxy = false,
                UseCookies = false
            });
        builder.Services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(context =>
                context.Request.Path == "/api/health"
                    ? RateLimitPartition.GetNoLimiter("health")
                    : RateLimitPartition.GetFixedWindowLimiter("auth", _ => new FixedWindowRateLimiterOptions
                    {
                        PermitLimit = 60,
                        Window = TimeSpan.FromMinutes(1)
                    })
            );
        });
    }

    public static void Configure(WebApplication app)
    {
        app.UseExceptionHandler();
        if(app.Services.GetService<WebAuthnService>() is not null)
        {
            app.UseRateLimiter();
        }
        app.Use(async (context, next) =>
        {
            context.Response.Headers.CacheControl = "no-store";
            await next();
        });
        app.UseFastEndpoints();
    }
}
