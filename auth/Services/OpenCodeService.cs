using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Voxpane.Auth.Services;

public sealed class OpenCodeSession
{
    public required string Token { get; init; }
}

public sealed class OpenCodeService(HttpClient client, IConfiguration configuration)
{
    private sealed record Registration(Uri Url, string Password);
    private sealed record PairingCode(string Code, [property: JsonPropertyName("expires_in")] int ExpiresIn);

    public async Task<OpenCodeSession?> PairAsync(CancellationToken ct)
    {
        try
        {
            string path = configuration["OpenCode:RegistrationPath"] ?? "/run/opencode/service.json";
            await using var file = File.OpenRead(path);
            var service = await JsonSerializer.DeserializeAsync<Registration>(file, JsonSerializerOptions.Web, ct);
            if(service?.Url is not { IsAbsoluteUri: true, Scheme: "http" } url
                || url.Host is not ("127.0.0.1" or "localhost" or "0.0.0.0" or "[::1]" or "[::]")
                || string.IsNullOrWhiteSpace(service.Password))
            {
                return null;
            }

            string host = url.Host.Contains(':') ? "[::1]" : "127.0.0.1";
            string origin = $"http://{host}:{url.Port}";
            using var request = new HttpRequestMessage(HttpMethod.Post, $"{origin}/api/pair");
            string basic = Convert.ToBase64String(Encoding.UTF8.GetBytes($"opencode:{service.Password}"));
            request.Headers.Authorization = new AuthenticationHeaderValue("Basic", basic);
            using var response = await client.SendAsync(request, ct);
            if(!response.IsSuccessStatusCode)
            {
                return null;
            }

            var pairing = await response.Content.ReadFromJsonAsync<PairingCode>(ct);
            if(pairing is not { ExpiresIn: > 0, Code.Length: > 0 }
                || !pairing.Code.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))
            {
                return null;
            }

            using var redeem = new HttpRequestMessage(HttpMethod.Get, $"{origin}/auth/connect/{pairing.Code}");
            redeem.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            using var result = await client.SendAsync(redeem, ct);
            if(!result.IsSuccessStatusCode)
            {
                return null;
            }

            var session = await result.Content.ReadFromJsonAsync<OpenCodeSession>(ct);
            return string.IsNullOrWhiteSpace(session?.Token) ? null : session;
        }
        catch(Exception ex) when(ex is IOException or UnauthorizedAccessException or HttpRequestException
            or JsonException or TaskCanceledException or FormatException)
        {
            return null;
        }
    }
}
