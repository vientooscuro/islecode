// Latency on this Mac, per compute units: the load, the first prediction (which may specialize the model for the
// device) and `iterations` timed predictions after `warmup` untimed ones. Samples go back raw; lib/stats.js sums them.
import CoreML
import Foundation

func measure(_ params: [String: Any], context: Context) throws -> [String: Any] {
    let url = try modelURL(params)
    let names = params["computeUnits"] as? [String] ?? ["all"]
    let iterations = min(max(params["iterations"] as? Int ?? 50, 1), 10000)
    let warmup = min(max(params["warmup"] as? Int ?? 3, 0), 100)
    var runs: [[String: Any]] = []
    for name in names {
        try context.checkCancelled()
        var run: [String: Any] = ["computeUnits": name]
        do {
            let units = try computeUnits(name)
            context.progress(["computeUnits": name, "phase": "load", "done": 0, "total": iterations])
            let (model, loadMs) = try loadModel(url, units: units)
            run["loadMs"] = loadMs
            let (inputs, made) = try makeInputs(model.modelDescription)
            run["inputs"] = made
            let predict = try predictor(model)
            let first = DispatchTime.now().uptimeNanoseconds
            try predict(inputs)
            run["firstMs"] = Double(DispatchTime.now().uptimeNanoseconds - first) / 1e6
            for _ in 0 ..< warmup {
                try context.checkCancelled()
                try predict(inputs)
            }
            var samples: [Double] = []
            samples.reserveCapacity(iterations)
            var lastReport = DispatchTime.now().uptimeNanoseconds
            for index in 0 ..< iterations {
                try context.checkCancelled()
                let start = DispatchTime.now().uptimeNanoseconds
                try autoreleasepool { try predict(inputs) }
                let end = DispatchTime.now().uptimeNanoseconds
                samples.append(Double(end - start) / 1e6)
                if end - lastReport > 250_000_000 {
                    lastReport = end
                    context.progress(["computeUnits": name, "phase": "predict", "done": index + 1, "total": iterations])
                }
            }
            run["samples"] = samples
        } catch let error as HelperError where error.code == "cancelled" {
            throw error
        } catch {
            run["error"] = describeError(error)
        }
        runs.append(run)
        context.progress(["computeUnits": name, "phase": "done", "done": iterations, "total": iterations])
    }
    return ["runs": runs, "iterations": iterations, "warmup": warmup]
}

/// A prediction closure; a stateful model (macOS 15) predicts with one state made once, as an app does.
func predictor(_ model: MLModel) throws -> (MLFeatureProvider) throws -> Void {
    if #available(macOS 15.0, *), !model.modelDescription.stateDescriptionsByName.isEmpty {
        let state = model.makeState()
        return { inputs in
            do {
                _ = try model.prediction(from: inputs, using: state)
            } catch {
                throw HelperError(code: "prediction-failed", message: describeError(error))
            }
        }
    }
    return { inputs in
        do {
            _ = try model.prediction(from: inputs)
        } catch {
            throw HelperError(code: "prediction-failed", message: describeError(error))
        }
    }
}
