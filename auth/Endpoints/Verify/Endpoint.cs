using FastEndpoints;
using Fido2NetLib;
using Voxpane.Auth.Services;

namespace Voxpane.Auth.Endpoints.Verify;

public sealed class Endpoint(WebAuthnService webAuthn, OpenCodeService openCode)
    : Endpoint<AuthenticatorAssertionRawResponse, OpenCodeSession>
{
    public override void Configure()
    {
        Post("/voxpane/auth/verify");
        AllowAnonymous();
    }

    public override async Task HandleAsync(AuthenticatorAssertionRawResponse request, CancellationToken ct)
    {
        if(!await webAuthn.VerifyAsync(request, ct))
        {
            await Send.UnauthorizedAsync(ct);
            return;
        }

        var session = await openCode.PairAsync(ct);
        if(session is null)
        {
            await Send.StatusCodeAsync(StatusCodes.Status502BadGateway, ct);
            return;
        }
        await Send.OkAsync(session, ct);
    }
}
