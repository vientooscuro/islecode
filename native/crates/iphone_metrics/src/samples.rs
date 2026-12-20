use super::{Duration, Json, Result, Service, Value};
use serde_json::json;

// iOS 17.4+ runs on arm64 devices with 16 KiB VM pages. physFootprint is already in bytes.
const PAGE: u64 = 16 * 1024;
pub(super) const FIELDS: [&str; 10] = [
    "pid",
    "startAbsTime",
    "name",
    "cpuUsage",
    "physFootprint",
    "diskBytesRead",
    "diskBytesWritten",
    "platIdleWakeups",
    "intWakeups",
    "powerScore",
];

fn number(value: &Value) -> Option<f64> {
    value
        .as_real()
        .or_else(|| value.as_unsigned_integer().map(|v| v as f64))
        .filter(|v| v.is_finite() && *v >= 0.)
}

pub(super) struct Row(Vec<Value>);

impl Row {
    fn field(&self, key: &str) -> Option<&Value> {
        self.0.get(FIELDS.iter().position(|name| *name == key)?)
    }

    fn count(&self, key: &str) -> Option<u64> {
        self.field(key)?.as_unsigned_integer()
    }

    pub(super) fn matches(&self, pid: u32, name: &str, started: &mut Option<u64>) -> bool {
        let Some(time) = self.count("startAbsTime") else {
            return false;
        };
        self.count("pid") == Some(pid as u64)
            && self.field("name").and_then(Value::as_string) == Some(name)
            && *started.get_or_insert(time) == time
    }
}

#[derive(Default)]
pub(super) struct Snapshot {
    total: Option<u64>,
    free: Option<u64>,
    cores: Option<u64>,
    busy: Option<f64>,
}

impl Snapshot {
    pub(super) async fn read(&mut self, tap: &mut Service<'_>, key: &str) -> Result<Option<Row>> {
        loop {
            let message = tap
                .read_message()
                .await
                .map_err(|_| "Device disconnected")?;
            let Some(data) = message.data else { continue };
            if let Some(row) = self.take(data, key) {
                return Ok(row);
            }
        }
    }

    // Sysmontap can deliver CPU, VM and process rows together or in separate messages.
    // Only the selected process survives this call. A missing PID ends this stream.
    fn take(&mut self, data: Value, key: &str) -> Option<Option<Row>> {
        let mut result = None;
        let rows = match data {
            Value::Array(rows) => rows,
            item => vec![item],
        };
        for row in rows {
            let Some(mut d) = row.into_dictionary() else {
                continue;
            };
            if let Some(memory) = d.get("System").and_then(Value::as_array) {
                let bytes = |value: &Value| value.as_unsigned_integer()?.checked_mul(PAGE);
                self.total = memory.first().and_then(bytes);
                self.free = memory.get(1).and_then(bytes);
            }
            if let Some(usage) = d.get("SystemCPUUsage").and_then(Value::as_dictionary) {
                self.cores = d
                    .get("CPUCount")
                    .and_then(Value::as_unsigned_integer)
                    .filter(|n| *n > 0);
                self.busy = usage
                    .get("CPU_TotalLoad")
                    .and_then(number)
                    .zip(self.cores)
                    .map(|(sum, n)| sum / n as f64);
            }
            if let Some(mut processes) = d.remove("Processes").and_then(Value::into_dictionary) {
                result = Some(processes.remove(key).and_then(Value::into_array).map(Row));
            }
        }
        result
    }
}

pub(super) struct Counters {
    time: Duration,
    read: Option<u64>,
    written: Option<u64>,
    idle: Option<u64>,
    wakes: Option<u64>,
    network: Option<(u64, u64)>,
}

impl Counters {
    pub(super) fn new(row: &Row, time: Duration, network: Option<(u64, u64)>) -> Self {
        Self {
            time,
            read: row.count("diskBytesRead"),
            written: row.count("diskBytesWritten"),
            idle: row.count("platIdleWakeups"),
            wakes: row.count("intWakeups"),
            network,
        }
    }

    pub(super) fn report(
        &self,
        previous: Option<&Self>,
        row: &Row,
        system: &Snapshot,
        started: Option<u64>,
    ) -> Json {
        let rate = |counter: fn(&Self) -> Option<u64>| {
            let last = previous?;
            let seconds = self.time.checked_sub(last.time)?.as_secs_f64();
            if !(0.25..=3.).contains(&seconds) {
                return None;
            }
            Some(counter(self)?.checked_sub(counter(last)?)? as f64 / seconds)
        };
        let footprint = row.count("physFootprint");
        let other = system
            .total
            .zip(system.free)
            .zip(footprint)
            .and_then(|((total, free), process)| total.checked_sub(free)?.checked_sub(process));
        json!({
            "started": started.map(|time|time.to_string()),
            "cpuPercent": row.field("cpuUsage").and_then(number),
            "systemCpuPercent": system.busy,
            "logicalCores": system.cores,
            "footprintBytes": footprint,
            "totalMemoryBytes": system.total,
            "freeMemoryBytes": system.free,
            "otherMemoryBytes": other,
            "powerScore":row.field("powerScore").and_then(number),
            "wakeupsPerSec":rate(|c|c.wakes),
            "idleWakeupsPerSec":rate(|c|c.idle),
            "diskReadBps":rate(|c|c.read),
            "diskWriteBps":rate(|c|c.written),
            "networkInBps":rate(|c|c.network.map(|n|n.0)),
            "networkOutBps":rate(|c|c.network.map(|n|n.1)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use plist::to_value;

    #[test]
    fn iphone_samples_select_one_process_and_stop_on_exit_or_pid_reuse() {
        let mut system = Snapshot::default();
        let mut started = None;
        let packet = to_value(&json!([
            {"System":[1000,100],"CPUCount":6,"SystemCPUUsage":{"CPU_TotalLoad":240.0}},
            {"Processes":{"19":[19,1024,"Other"],"33":[33,12,"Route",110.5,8192,10,4,1,2,17.5]}}
        ]))
        .unwrap();
        let row = system.take(packet, "33").unwrap().unwrap();
        assert!(!row.matches(33, "Other", &mut started));
        assert!(row.matches(33, "Route", &mut started));
        let first = Counters::new(&row, Duration::ZERO, None).report(None, &row, &system, started);
        assert_eq!(first["systemCpuPercent"], 40.0);
        assert_eq!(first["cpuPercent"], 110.5);
        assert_eq!(first["powerScore"], 17.5);
        assert_eq!(first["otherMemoryBytes"], 900 * PAGE - 8192);
        assert_eq!(first["started"], "12");
        assert!(first["diskReadBps"].is_null());
        assert!(!first.to_string().contains("Other"));
        let reused = Row(vec![33.into(), 42.into(), "Route".into()]);
        assert!(!reused.matches(33, "Route", &mut started));
        assert!(
            system
                .take(to_value(&json!({"Processes":{}})).unwrap(), "33")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn iphone_samples_ignore_counter_resets_and_missing_network_values() {
        let previous = Counters {
            time: Duration::ZERO,
            read: Some(12),
            written: Some(50),
            idle: None,
            wakes: Some(0),
            network: Some((24, 8)),
        };
        let next = Counters {
            time: Duration::from_secs(2),
            read: Some(10),
            written: Some(250),
            idle: Some(12),
            wakes: Some(10),
            network: Some((72, 8)),
        };
        let row = Row(Vec::new());
        let report = next.report(Some(&previous), &row, &Snapshot::default(), None);
        assert!(report["diskReadBps"].is_null());
        assert!(report["idleWakeupsPerSec"].is_null());
        assert_eq!(report["wakeupsPerSec"], 5.0);
        assert_eq!(report["diskWriteBps"], 100.0);
        assert_eq!(report["networkInBps"], 24.0);
        assert_eq!(report["networkOutBps"], 0.0);
        let offline = Counters {
            network: None,
            ..next
        };
        assert!(
            offline.report(Some(&previous), &row, &Snapshot::default(), None)["networkInBps"]
                .is_null()
        );
    }
}
