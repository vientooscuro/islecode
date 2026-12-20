use idevice::{
    IdeviceService, ReadWrite,
    provider::RsdProvider,
    services::{
        core_device_proxy::CoreDeviceProxy,
        dvt::{
            message::AuxValue,
            remote_server::{Channel, RemoteServerClient},
        },
        rsd::RsdHandshake,
    },
    usbmuxd::UsbmuxdAddr,
};
use plist::{Dictionary, Value};
use serde_json::Value as Json;
use std::{
    io::{self, Read, Write},
    time::{Duration, Instant},
};
use tokio::time::timeout;

#[path = "samples.rs"]
mod samples;
use samples::{Counters, Snapshot};

type Instruments = RemoteServerClient<Box<dyn ReadWrite>>;
type Service<'a> = Channel<'a, Box<dyn ReadWrite>>;
type Result<T> = std::result::Result<T, &'static str>;

const SYSMON: &str = "com.apple.instruments.server.services.sysmontap";
const NETWORK: &str = "com.apple.xcode.debug-gauge-data-providers.NetworkStatistics";

pub async fn sample() -> Result<()> {
    // One bounded request on stdin. Neither the device ID nor the process name goes into argv or logs.
    let input: Json =
        serde_json::from_reader(io::stdin().take(4096)).map_err(|_| "Invalid request")?;
    let udid = input["device"]
        .as_str()
        .filter(|id| {
            (16..=40).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
        })
        .ok_or("Invalid device")?;
    let pid = input["pid"]
        .as_u64()
        .filter(|pid| (2..=i32::MAX as u64).contains(pid))
        .ok_or("Invalid PID")? as u32;
    let name = input["executable"]
        .as_str()
        .filter(|s| !s.is_empty() && !s.contains('/'))
        .ok_or("Invalid executable")?;
    let mut started = input["started"]
        .as_str()
        .and_then(|s| s.parse::<u64>().ok());
    let (mut server, mut network) = timeout(Duration::from_secs(12), connect(udid))
        .await
        .map_err(|_| "Device not responding")??;
    let mut tap = timeout(Duration::from_secs(5), subscribe(&mut server))
        .await
        .map_err(|_| "No Instruments response")??;
    let mut net = if let Some(server) = &mut network {
        timeout(Duration::from_secs(2), subscribe_network(server, pid))
            .await
            .ok()
            .and_then(std::result::Result::ok)
    } else {
        None
    };
    let clock = Instant::now();
    let mut previous = None;
    let mut snapshot = Snapshot::default();
    let key = pid.to_string();
    loop {
        let row = timeout(Duration::from_secs(6), snapshot.read(&mut tap, &key))
            .await
            .map_err(|_| "No Instruments samples")??;
        let Some(row) = row else {
            // Inactive apps can disappear from Sysmontap for seconds. CoreDevice knows
            // whether the executable is still running on this device.
            if writeln!(io::stdout().lock(), "{{\"missing\":true}}").is_err() {
                return Ok(());
            }
            continue;
        };
        let now = clock.elapsed();
        if !row.matches(pid, name, &mut started) {
            return Ok(());
        }
        let bytes = if let Some(channel) = &mut net {
            match timeout(
                Duration::from_millis(800),
                network_sample(channel, pid, &key),
            )
            .await
            {
                Ok(Ok(bytes)) => bytes,
                _ => {
                    net = None;
                    None
                }
            }
        } else {
            None
        };
        // Skip the provider's initial zero before it publishes the accumulated byte counts.
        let counters = Counters::new(&row, now, bytes.filter(|_| previous.is_some()));
        let sample = counters.report(previous.as_ref(), &row, &snapshot, started);
        if writeln!(io::stdout().lock(), "{sample}").is_err() {
            return Ok(());
        }
        previous = Some(counters);
    }
}

async fn connect(udid: &str) -> Result<(Instruments, Option<Instruments>)> {
    let address = UsbmuxdAddr::default();
    let device = address
        .connect(1)
        .await
        .map_err(|_| "Device service unavailable")?
        .get_device(udid)
        .await
        .map_err(|_| "Device not found")?;
    let provider = device.to_provider(address, "IsleCode");
    let proxy = CoreDeviceProxy::connect(&provider)
        .await
        .map_err(|_| "Paired developer device required")?;
    let port = proxy.tunnel_info().server_rsd_port;
    let mut handle = proxy
        .create_software_tunnel()
        .map_err(|_| "Device connection failed")?
        .to_async_handle();
    let socket = handle
        .connect_to_service_port(port)
        .await
        .map_err(|_| "Device services unavailable")?;
    let mut rsd = RsdHandshake::new(socket)
        .await
        .map_err(|_| "Device handshake failed")?;
    if rsd
        .properties
        .get("UniqueDeviceID")
        .and_then(Value::as_string)
        != Some(udid)
    {
        return Err("Device mismatch");
    }
    let server = rsd
        .connect(&mut handle)
        .await
        .map_err(|_| "Instruments unavailable")?;
    // Keep the optional network request/reply channel independent of the streaming process samples.
    let network = timeout(Duration::from_secs(2), rsd.connect(&mut handle))
        .await
        .ok()
        .and_then(std::result::Result::ok);
    Ok((server, network))
}

async fn subscribe(server: &mut Instruments) -> Result<Service<'_>> {
    let mut tap = server
        .make_channel(SYSMON)
        .await
        .map_err(|_| "Process counters unavailable")?;
    let array = |values: &[&str]| Value::Array(values.iter().map(|s| Value::from(*s)).collect());
    let mut config = Dictionary::new();
    for (key, value) in [
        ("ur", Value::from(1000)),
        ("bm", Value::from(0)),
        ("procAttrs", array(&samples::FIELDS)),
        ("sysAttrs", array(&["physMemSize", "vmFreeCount"])),
        ("cpuUsage", Value::from(true)),
        ("physFootprint", Value::from(true)),
        ("sampleInterval", Value::from(1_000_000_000)),
    ] {
        config.insert(key.into(), value);
    }
    tap.call_method(
        Some("setConfig:"),
        Some(vec![AuxValue::archived_value(Value::Dictionary(config))]),
        false,
    )
    .await
    .map_err(|_| "Cannot configure Instruments")?;
    tap.call_method(Some("start"), None, false)
        .await
        .map_err(|_| "Cannot start Instruments")?;
    Ok(tap)
}

fn pids(pid: u32) -> AuxValue {
    AuxValue::archived_value(Value::Array(vec![Value::from(pid)]))
}

async fn subscribe_network(server: &mut Instruments, pid: u32) -> Result<Service<'_>> {
    let mut net = server
        .make_channel(NETWORK)
        .await
        .map_err(|_| "Network counters unavailable")?;
    net.call_method(Some("startSamplingForPIDs:"), Some(vec![pids(pid)]), true)
        .await
        .map_err(|_| "Network counters unavailable")?;
    net.read_message()
        .await
        .map_err(|_| "Network counters unavailable")?;
    Ok(net)
}

async fn network_sample(net: &mut Service<'_>, pid: u32, key: &str) -> Result<Option<(u64, u64)>> {
    let args = vec![
        AuxValue::archived_value(Value::Dictionary(Dictionary::new())),
        pids(pid),
    ];
    net.call_method(Some("sampleAttributes:forPIDs:"), Some(args), true)
        .await
        .map_err(|_| "Network request failed")?;
    let result = net
        .read_message()
        .await
        .map_err(|_| "Network response failed")?;
    // The provider can acknowledge setup with a dictionary before the first per-PID counters.
    // An absent row is a gap, not a broken channel. Start rates at the next complete pair.
    let data = result
        .data
        .as_ref()
        .and_then(Value::as_dictionary)
        .and_then(|d| d.get(key))
        .and_then(Value::as_dictionary);
    let bytes = |k: &str| data?.get(k)?.as_unsigned_integer();
    Ok(bytes("net.rx.bytes").zip(bytes("net.tx.bytes")))
}
