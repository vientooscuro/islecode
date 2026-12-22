//! Certificates, Identifiers & Profiles of developer.apple.com with the same web session, after spaceship's
//! portal_client.rb: what a member needs to sign without an App Store Connect API key. It lists and creates. It never
//! revokes, deletes or changes what was there before.

mod matching;
mod refusal;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

pub use matching::{InstalledProfile, Mismatch, SigningNeed, certificate_fingerprint, choose_profile};
pub(crate) use refusal::plain;
pub use refusal::{Refusal, RefusalReason, Right};

use crate::client::encode;
use crate::cookies::parse_iso;
use crate::transport::split_https_url;
use crate::{Error, Request, Response, Result, Session};

const BASE: &str = "https://developer.apple.com/services-account/QH65B2/account";
/// Apple takes 500 at most.
const PAGE_SIZE: usize = 500;
const MAX_PAGES: usize = 50;

/// A team of the developer portal, with its ten-character id. App Store Connect numbers the same team otherwise.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortalTeam {
    pub id: String,
    pub name: String,
    /// `Company/Organization`, `Individual` or `In-House`.
    pub kind: String,
    /// False when the membership ended.
    pub active: bool,
    /// The member's roles, as the portal spells them.
    pub roles: Vec<String>,
    /// The member's separate rights. The portal leaves this empty for many members, so a refusal is what counts.
    pub rights: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    /// Also iPadOS, watchOS and visionOS.
    Ios,
    TvOs,
    MacOs,
}

impl Platform {
    fn slug(self) -> &'static str {
        if self == Platform::MacOs { "mac" } else { "ios" }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CertificateKind {
    Development,
    Distribution,
    DeveloperId,
}

impl CertificateKind {
    /// The type of a new certificate first, then the older ones that sign the same.
    fn types(self) -> &'static [&'static str] {
        match self {
            CertificateKind::Development => &["83Q87W3TGH", "5QPB9NHCEI"],
            CertificateKind::Distribution => &["WXV89964HE", "R58UK2EWSO"],
            CertificateKind::DeveloperId => &["W0EURJRMC5", "DIVN2GW3XT"],
        }
    }

    fn slug(self) -> &'static str {
        if self == CertificateKind::DeveloperId { "mac" } else { "ios" }
    }

    fn right(self) -> Right {
        match self {
            CertificateKind::Development => Right::DevelopmentCertificate,
            CertificateKind::Distribution => Right::DistributionCertificate,
            CertificateKind::DeveloperId => Right::DeveloperIdCertificate,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Certificate {
    pub id: String,
    pub name: String,
    /// Hexadecimal.
    pub serial: String,
    pub owner: String,
    /// Unix seconds.
    pub expires: Option<i64>,
    /// False while an Admin has to approve the request, or after a revoke.
    pub issued: bool,
    type_id: String,
    kind: CertificateKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Device {
    #[serde(rename = "deviceId")]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(rename = "deviceNumber")]
    pub udid: String,
    /// `iphone`, `ipad`, `tvOS`, `mac` and others.
    #[serde(default, rename = "deviceClass")]
    pub class: Option<String>,
    #[serde(default)]
    status: Option<String>,
}

impl Device {
    /// A disabled device keeps its slot and goes into no profile.
    pub fn enabled(&self) -> bool {
        self.status.as_deref() != Some("r")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct AppId {
    #[serde(rename = "appIdId")]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(rename = "identifier")]
    pub bundle_id: String,
    /// Before the bundle id in the `application-identifier` entitlement: the team id, or an older prefix.
    #[serde(default)]
    pub prefix: String,
    #[serde(default, rename = "isWildCard")]
    pub wildcard: bool,
    /// The features that are on, None when the portal did not say.
    #[serde(default, rename = "enabledFeatures")]
    enabled: Option<Vec<String>>,
}

impl AppId {
    /// Whether the capability is on. None when the portal did not say.
    pub fn allows(&self, capability: Capability) -> Option<bool> {
        self.enabled.as_ref().map(|enabled| enabled.iter().any(|feature| feature == capability.0[0].0))
    }
}

/// An app id that this session made, the only kind whose capabilities can be turned on here.
#[derive(Debug)]
pub struct NewAppId(AppId);

impl NewAppId {
    pub fn app_id(&self) -> &AppId {
        &self.0
    }
}

/// A capability of an app id, by the entitlement that needs it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capability(&'static [(&'static str, &'static str)]);

impl Capability {
    /// None for an entitlement that needs no capability of the app id, or whose id at the portal is not known. The ids are
    /// those of spaceship's portal/app_service.rb. It has none for Sign in with Apple, App Attest, WeatherKit, time-sensitive
    /// notifications and other later ones: Apple documents these for the App Store Connect API only.
    pub fn for_entitlement(entitlement: &str) -> Option<Self> {
        let features: &[(&str, &str)] = match entitlement {
            "aps-environment" | "com.apple.developer.aps-environment" => &[("push", "true")],
            "com.apple.security.application-groups" => &[("APG3427HIY", "true")],
            "com.apple.developer.associated-domains" => &[("SKC3T5S89Y", "true")],
            "com.apple.developer.healthkit" => &[("HK421J6T7P", "true")],
            "inter-app-audio" => &[("IAD53UNK2F", "true")],
            "com.apple.developer.ubiquity-kvstore-identifier" => &[("iCloud", "true")],
            "com.apple.developer.homekit" => &[("homeKit", "true")],
            "com.apple.developer.siri" => &[("SI015DKUHP", "true")],
            "com.apple.developer.pass-type-identifiers" => &[("passbook", "true")],
            "com.apple.developer.in-app-payments" => &[("OM633U5T5G", "true")],
            "com.apple.developer.ClassKit-environment" => &[("PKTJAN2017", "true")],
            "com.apple.developer.authentication-services.autofill-credential-provider" => &[("CPEQ28MX4E", "true")],
            "com.apple.developer.nfc.readersession.formats" => &[("NFCTRMAY17", "true")],
            "com.apple.developer.networking.wifi-info" => &[("AWEQ28MY3E", "true")],
            "com.apple.developer.networking.HotspotConfiguration" => &[("HSC639VEI8", "true")],
            "com.apple.developer.networking.multipath" => &[("MP49FN762P", "true")],
            "com.apple.developer.networking.networkextension" => &[("NWEXT04537", "true")],
            "com.apple.developer.networking.vpn.api" => &[("V66P55NK2I", "true")],
            "com.apple.external-accessory.wireless-configuration" => &[("WC421J6T7P", "true")],
            "com.apple.developer.default-data-protection" => &[("dataProtection", "complete")],
            "com.apple.developer.icloud-services" | "com.apple.developer.icloud-container-identifiers" => &[("iCloud", "true"), ("cloudKitVersion", "2")],
            _ => return None,
        };
        Some(Capability(features))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileKind {
    Development,
    AdHoc,
    AppStore,
    DeveloperId,
}

impl ProfileKind {
    fn method(self) -> &'static str {
        match self {
            ProfileKind::Development => "limited",
            ProfileKind::AdHoc => "adhoc",
            ProfileKind::AppStore => "store",
            ProfileKind::DeveloperId => "direct",
        }
    }

    fn right(self) -> Right {
        if self == ProfileKind::Development { Right::DevelopmentProfile } else { Right::DistributionProfile }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub uuid: String,
    /// None for an in-house profile.
    pub kind: Option<ProfileKind>,
    pub platform: Platform,
    /// False when it expired, or when a certificate or an app id of it changed.
    pub active: bool,
    pub expires: Option<i64>,
    pub managed_by_xcode: bool,
}

/// What a profile of the portal holds, by the ids of the portal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileContent {
    pub app_id: AppId,
    pub certificate_ids: Vec<String>,
    pub device_ids: Vec<String>,
}

pub struct NewProfile<'a> {
    pub name: &'a str,
    pub kind: ProfileKind,
    pub platform: Platform,
    pub app_id: &'a AppId,
    pub certificates: &'a [Certificate],
    /// For a development and an ad hoc profile only.
    pub devices: &'a [Device],
}

#[derive(Clone, Copy)]
enum Family {
    Certificates,
    Devices,
    AppIds,
    Profiles,
}

/// The portal for one team.
pub struct Portal<'a> {
    session: &'a mut Session,
    team_id: String,
    /// `csrf` and `csrf_ts` of each family's last answer, which the portal wants back before it creates anything.
    tokens: [Option<(String, String)>; 4],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TeamAnswer {
    team_id: String,
    #[serde(default)]
    name: String,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    current_team_member: Member,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Member {
    roles: Option<Vec<String>>,
    privileges: Option<serde_json::Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CertificateAnswer {
    #[serde(default)]
    certificate_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    owner_name: Option<String>,
    #[serde(default)]
    status_string: Option<String>,
    #[serde(default)]
    expiration_date: Option<String>,
    #[serde(default)]
    certificate_type_display_id: Option<String>,
    #[serde(default)]
    serial_num: Option<String>,
    /// A new request nests the certificate.
    #[serde(default)]
    certificate: Option<NestedCertificate>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NestedCertificate {
    #[serde(default)]
    serial_number: Option<String>,
}

impl CertificateAnswer {
    fn read(self, kind: CertificateKind) -> Certificate {
        Certificate {
            id: self.certificate_id.unwrap_or_default(),
            name: self.name.unwrap_or_default(),
            serial: self.serial_num.or(self.certificate.and_then(|certificate| certificate.serial_number)).unwrap_or_default(),
            owner: self.owner_name.unwrap_or_default(),
            expires: self.expiration_date.as_deref().and_then(parse_iso),
            issued: self.status_string.as_deref() == Some("Issued"),
            type_id: self.certificate_type_display_id.unwrap_or_else(|| kind.types()[0].to_owned()),
            kind,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileAnswer {
    provisioning_profile_id: String,
    #[serde(default)]
    name: String,
    #[serde(default, rename = "UUID")]
    uuid: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    distribution_method: Option<String>,
    #[serde(default)]
    sub_platform: Option<String>,
    #[serde(default)]
    date_expire: Option<String>,
    #[serde(default)]
    managing_app: Option<String>,
}

impl ProfileAnswer {
    /// None without a proper UUID, which becomes the name of the profile's file.
    fn read(self, platform: Platform) -> Option<Profile> {
        let uuid = self.uuid.filter(|uuid| is_uuid(uuid))?;
        let kinds = [ProfileKind::Development, ProfileKind::AdHoc, ProfileKind::AppStore, ProfileKind::DeveloperId];
        Some(Profile {
            id: self.provisioning_profile_id,
            name: self.name,
            uuid,
            kind: kinds.into_iter().find(|kind| Some(kind.method()) == self.distribution_method.as_deref()),
            platform: if self.sub_platform.as_deref() == Some("tvOS") { Platform::TvOs } else { platform },
            active: self.status.as_deref() == Some("Active"),
            expires: self.date_expire.as_deref().and_then(parse_iso),
            managed_by_xcode: self.managing_app.as_deref() == Some("Xcode"),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContentAnswer {
    app_id: AppId,
    #[serde(default)]
    certificates: Vec<CertificateAnswer>,
    #[serde(default)]
    devices: Vec<Device>,
}

impl Session {
    /// The developer teams of the account, which are not in the order of [`crate::Account::teams`].
    pub fn portal_teams(&mut self) -> Result<Vec<PortalTeam>> {
        let step = "developer team list";
        let answer = self.client.send(step, form_request("listTeams.action", &[]))?;
        let teams: Vec<TeamAnswer> = part(refusal::accepted(&answer, step, Right::View)?, "teams", step)?;
        Ok(teams
            .into_iter()
            .map(|team| PortalTeam {
                id: team.team_id,
                name: team.name,
                kind: team.kind.unwrap_or_default(),
                active: team.status.as_deref() == Some("active"),
                roles: team.current_team_member.roles.unwrap_or_default(),
                rights: team
                    .current_team_member
                    .privileges
                    .into_iter()
                    .flatten()
                    .filter(|(_, granted)| *granted != Value::Bool(false) && !granted.is_null())
                    .map(|(right, _)| right)
                    .collect(),
            })
            .collect())
    }

    pub fn portal(&mut self, team_id: &str) -> Portal<'_> {
        Portal { session: self, team_id: team_id.to_owned(), tokens: [const { None }; 4] }
    }
}

impl Portal<'_> {
    pub fn certificates(&mut self, kind: CertificateKind) -> Result<Vec<Certificate>> {
        let path = format!("{}/certificate/listCertRequests.action", kind.slug());
        let types = kind.types().join(",");
        let answers: Vec<CertificateAnswer> =
            self.list("certificate list", Family::Certificates, &path, "certRequests", &[("types", &types), ("sort", "certRequestStatusCode=asc")])?;
        Ok(answers.into_iter().map(|certificate| certificate.read(kind)).collect())
    }

    /// `request` is the PEM of a certificate signing request. Its private key stays where the caller made it.
    pub fn create_certificate(&mut self, kind: CertificateKind, request: &str) -> Result<Certificate> {
        let step = "certificate creation";
        let request = request.trim();
        if !request.starts_with("-----BEGIN CERTIFICATE REQUEST-----") || !request.ends_with("-----END CERTIFICATE REQUEST-----") {
            return Err(Error::ProtocolChanged { step, status: None });
        }
        if self.tokens[Family::Certificates as usize].is_none() {
            self.certificates(kind)?;
        }
        let path = format!("{}/certificate/submitCertificateRequest.action", kind.slug());
        let answer = self.create(step, Family::Certificates, &path, kind.right(), &[("type", kind.types()[0]), ("csrContent", request)])?;
        Ok(part::<CertificateAnswer>(answer, "certRequest", step)?.read(kind))
    }

    /// The certificate in DER.
    pub fn download_certificate(&mut self, certificate: &Certificate) -> Result<Vec<u8>> {
        let step = "certificate download";
        let path = format!("{}/certificate/downloadCertificateContent.action", certificate.kind.slug());
        let fields = [("certificateId", certificate.id.as_str()), ("type", &certificate.type_id)];
        self.download(step, Family::Certificates, &path, &fields, |body| body.first() == Some(&0x30) && contains(body, b"Apple Inc"))
    }

    pub fn devices(&mut self, platform: Platform) -> Result<Vec<Device>> {
        let path = format!("{}/device/listDevices.action", platform.slug());
        self.list("device list", Family::Devices, &path, "devices", &[("sort", "name=asc"), ("includeRemovedDevices", "true")])
    }

    /// The device with this UDID, registered now when the team does not have it. A disabled one stays as it is.
    pub fn register_device(&mut self, platform: Platform, name: &str, udid: &str) -> Result<Device> {
        let step = "device registration";
        if let Some(device) = self.devices(platform)?.into_iter().find(|device| device.udid.eq_ignore_ascii_case(udid)) {
            return Ok(device);
        }
        let path = format!("{}/device/addDevices.action", platform.slug());
        // The portal finds the real class by the UDID.
        let class = if platform == Platform::MacOs { "mac" } else { "iphone" };
        // It refuses a longer name.
        let name: String = name.chars().take(50).collect();
        let fields = [("deviceClasses", class), ("deviceNumbers", udid), ("deviceNames", &name), ("register", "single")];
        let mut answer = self.create(step, Family::Devices, &path, Right::Device, &fields)?;
        let devices: Vec<Device> = part(answer.clone(), "devices", step)?;
        if let Some(device) = devices.into_iter().next() {
            return Ok(device);
        }
        let messages = answer["validationMessages"].as_array_mut().map(std::mem::take).unwrap_or_default();
        let messages: Vec<&str> = messages.iter().filter_map(|message| message["validationUserMessage"].as_str()).collect();
        Err(refusal::classify(step, Right::Device, None, &messages.join(" ")))
    }

    pub fn app_ids(&mut self, platform: Platform) -> Result<Vec<AppId>> {
        let path = format!("{}/identifiers/listAppIds.action", platform.slug());
        self.list("app ID list", Family::AppIds, &path, "appIds", &[("sort", "name=asc")])
    }

    /// The explicit app id of a bundle id.
    pub fn find_app_id(&mut self, platform: Platform, bundle_id: &str) -> Result<Option<AppId>> {
        let find = |ids: Vec<AppId>| ids.into_iter().find(|id| !id.wildcard && id.bundle_id.eq_ignore_ascii_case(bundle_id));
        let found = find(self.app_ids(platform)?);
        // A Catalyst app has the app id of its iOS app.
        if found.is_none() && platform == Platform::MacOs {
            return Ok(find(self.app_ids(Platform::Ios)?));
        }
        Ok(found)
    }

    pub fn create_app_id(&mut self, platform: Platform, name: &str, bundle_id: &str) -> Result<NewAppId> {
        let step = "app ID creation";
        if bundle_id.is_empty() || !bundle_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-')) {
            return Err(Error::ProtocolChanged { step, status: None });
        }
        if self.tokens[Family::AppIds as usize].is_none() {
            self.app_ids(platform)?;
        }
        // The portal refuses other characters in a name.
        let name: String = name.chars().filter(|character| character.is_ascii_alphanumeric() || matches!(character, ' ' | '-')).collect();
        let name = if name.trim().is_empty() { bundle_id.replace('.', " ") } else { name };
        let path = format!("{}/identifiers/addAppId.action", platform.slug());
        let fields = [("name", name.as_str()), ("type", "explicit"), ("identifier", bundle_id), ("inAppPurchase", "on"), ("gameCenter", "on")];
        let answer = self.create(step, Family::AppIds, &path, Right::AppId, &fields)?;
        part(answer, "appId", step).map(NewAppId)
    }

    pub fn enable_capability(&mut self, app_id: &NewAppId, capability: Capability) -> Result<()> {
        for (feature, value) in capability.0 {
            let path = if *feature == "push" { "ios/identifiers/updatePushService.action" } else { "ios/identifiers/updateService.action" };
            let fields = [("displayId", app_id.0.id.as_str()), ("featureType", feature), ("featureValue", value)];
            self.create("app capability", Family::AppIds, path, Right::AppId, &fields)?;
        }
        Ok(())
    }

    pub fn profiles(&mut self, platform: Platform) -> Result<Vec<Profile>> {
        let path = format!("{}/profile/listProvisioningProfiles.action", platform.slug());
        let fields = [("sort", "name=asc"), ("includeInactiveProfiles", "true"), ("onlyCountLists", "true")];
        let answers: Vec<ProfileAnswer> = self.list("profile list", Family::Profiles, &path, "provisioningProfiles", &fields)?;
        let family = if platform == Platform::MacOs { Platform::MacOs } else { Platform::Ios };
        Ok(answers.into_iter().filter_map(|profile| profile.read(family)).filter(|profile| profile.platform == platform).collect())
    }

    /// The list names neither the app id nor the certificates of a profile.
    pub fn profile_content(&mut self, profile: &Profile) -> Result<ProfileContent> {
        let step = "profile details";
        let path = format!("{}/profile/getProvisioningProfile.action", profile.platform.slug());
        let answer = self.create(step, Family::Profiles, &path, Right::View, &[("provisioningProfileId", &profile.id)])?;
        let content: ContentAnswer = part(answer, "provisioningProfile", step)?;
        Ok(ProfileContent {
            app_id: content.app_id,
            certificate_ids: content.certificates.into_iter().filter_map(|certificate| certificate.certificate_id).collect(),
            device_ids: content.devices.into_iter().map(|device| device.id).collect(),
        })
    }

    pub fn create_profile(&mut self, new: &NewProfile) -> Result<Profile> {
        let step = "profile creation";
        self.profile_tokens(new.platform)?;
        let path = format!("{}/profile/createProvisioningProfile.action", new.platform.slug());
        let mut fields = vec![("provisioningProfileName", new.name), ("appIdId", &new.app_id.id), ("distributionType", new.kind.method())];
        fields.extend(new.certificates.iter().map(|certificate| ("certificateIds", certificate.id.as_str())));
        match new.kind {
            ProfileKind::Development | ProfileKind::AdHoc => fields.extend(new.devices.iter().map(|device| ("deviceIds", device.id.as_str()))),
            ProfileKind::AppStore | ProfileKind::DeveloperId => fields.push(("deviceIds", "")),
        }
        if new.platform == Platform::TvOs {
            fields.push(("subPlatform", "tvOS"));
        }
        let answer = self.create(step, Family::Profiles, &path, new.kind.right(), &fields)?;
        part::<ProfileAnswer>(answer, "provisioningProfile", step)?.read(new.platform).ok_or(Error::ProtocolChanged { step, status: Some(200) })
    }

    /// The `.mobileprovision` or `.provisionprofile` file.
    pub fn download_profile(&mut self, profile: &Profile) -> Result<Vec<u8>> {
        self.profile_tokens(profile.platform)?;
        let path = format!("{}/profile/downloadProfileContent", profile.platform.slug());
        self.download("profile download", Family::Profiles, &path, &[("provisioningProfileId", &profile.id)], |body| contains(body, b"DOCTYPE plist PUBLIC"))
    }

    /// One listed profile is enough for the tokens.
    fn profile_tokens(&mut self, platform: Platform) -> Result<()> {
        if self.tokens[Family::Profiles as usize].is_none() {
            let step = "profile list";
            let path = format!("{}/profile/listProvisioningProfiles.action", platform.slug());
            let fields = [("teamId", self.team_id.as_str()), ("pageNumber", "1"), ("pageSize", "1"), ("sort", "name=asc")];
            let answer = self.send(step, Family::Profiles, form_request(&path, &fields))?;
            refusal::accepted(&answer, step, Right::View)?;
        }
        Ok(())
    }

    fn list<T: DeserializeOwned>(&mut self, step: &'static str, family: Family, path: &str, name: &str, fields: &[(&str, &str)]) -> Result<Vec<T>> {
        let mut all = Vec::new();
        for page in 1..=MAX_PAGES {
            let (number, size, team_id) = (page.to_string(), PAGE_SIZE.to_string(), self.team_id.clone());
            let mut form = vec![("teamId", team_id.as_str()), ("pageNumber", &number), ("pageSize", &size)];
            form.extend(fields);
            let answer = self.send(step, family, form_request(path, &form))?;
            let items: Vec<T> = part(refusal::accepted(&answer, step, Right::View)?, name, step)?;
            let last = items.len() < PAGE_SIZE;
            all.extend(items);
            if last {
                return Ok(all);
            }
        }
        Err(Error::ProtocolChanged { step, status: None })
    }

    fn create(&mut self, step: &'static str, family: Family, path: &str, right: Right, fields: &[(&str, &str)]) -> Result<Value> {
        let team_id = self.team_id.clone();
        let mut form = vec![("teamId", team_id.as_str())];
        form.extend(fields);
        let answer = self.send(step, family, form_request(path, &form))?;
        refusal::accepted(&answer, step, right)
    }

    fn download(&mut self, step: &'static str, family: Family, path: &str, fields: &[(&str, &str)], valid: impl Fn(&[u8]) -> bool) -> Result<Vec<u8>> {
        let url = format!("{BASE}/{path}?teamId={}&{}", encode(&self.team_id), form(fields));
        let answer = self.send(step, family, portal_request("GET", url))?;
        if answer.is_success() && valid(&answer.body) {
            return Ok(answer.body.to_vec());
        }
        refusal::accepted(&answer, step, Right::View)?;
        Err(Error::ProtocolChanged { step, status: Some(answer.status) })
    }

    fn send(&mut self, step: &'static str, family: Family, mut request: Request) -> Result<Response> {
        if let Some((token, time)) = &self.tokens[family as usize] {
            request = request.header("csrf", token.as_str()).header("csrf_ts", time.as_str());
        }
        let answer = self.session.client.send(step, request)?;
        if let (Some(token), Some(time)) = (answer.header("csrf"), answer.header("csrf_ts")) {
            self.tokens[family as usize] = Some((token.to_owned(), time.to_owned()));
        }
        Ok(answer)
    }
}

fn portal_request(method: &'static str, url: String) -> Request {
    Request::new(method, url)
        .header("Accept", "application/json, text/javascript, */*; q=0.01")
        .header("Referer", "https://developer.apple.com/account/resources/")
        .header("X-Requested-With", "XMLHttpRequest")
}

fn form_request(path: &str, fields: &[(&str, &str)]) -> Request {
    let mut request = portal_request("POST", format!("{BASE}/{path}")).header("Content-Type", "application/x-www-form-urlencoded");
    request.body = Some(form(fields).into_bytes().into());
    request
}

/// A list repeats its name, as spaceship's FlatParamsEncoder does.
fn form(fields: &[(&str, &str)]) -> String {
    fields.iter().map(|(name, value)| format!("{name}={}", encode(value))).collect::<Vec<_>>().join("&")
}

fn part<T: DeserializeOwned>(mut answer: Value, name: &str, step: &'static str) -> Result<T> {
    let value = answer.get_mut(name).map(Value::take).unwrap_or_default();
    serde_json::from_value(value).map_err(|_| Error::ProtocolChanged { step, status: Some(200) })
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36 && text.bytes().enumerate().all(|(index, byte)| if matches!(index, 8 | 13 | 18 | 23) { byte == b'-' } else { byte.is_ascii_hexdigit() })
}

fn contains(body: &[u8], text: &[u8]) -> bool {
    body.windows(text.len()).any(|part| part == text)
}

/// Whether the portal sent the request away to sign in.
fn asks_to_sign_in(answer: &Response) -> bool {
    (300..400).contains(&answer.status) && answer.header("Location").and_then(split_https_url).is_some_and(|(host, _)| host == "idmsa.apple.com")
}

#[cfg(test)]
mod tests;
