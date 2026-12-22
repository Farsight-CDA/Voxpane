FROM mcr.microsoft.com/dotnet/sdk:11.0 AS build
WORKDIR /src
COPY NuGet.config Voxpane.Auth.csproj ./
RUN dotnet restore
COPY . .
RUN dotnet publish -c Release --no-restore -o /out

FROM mcr.microsoft.com/dotnet/aspnet:11.0
WORKDIR /app
COPY --from=build /out .
USER $APP_UID
ENTRYPOINT ["dotnet", "Voxpane.Auth.dll"]
