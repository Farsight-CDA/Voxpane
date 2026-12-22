using FastEndpoints;
using Fido2NetLib;
using Voxpane.Auth.Services;

namespace Voxpane.Auth.Endpoints.Challenge;

public sealed class Endpoint(WebAuthnService webAuthn) : EndpointWithoutRequest<AssertionOptions>
{
    public override void Configure()
    {
        Post("/voxpane/auth/challenge");
        AllowAnonymous();
    }

    public override async Task HandleAsync(CancellationToken ct)
        => await Send.OkAsync(webAuthn.Challenge(), ct);
}
