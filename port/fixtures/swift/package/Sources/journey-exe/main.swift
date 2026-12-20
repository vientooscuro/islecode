import Foundation
import Greeter
import ObjCShim

let greeting = makeGreeting(name: "RSCode", times: 2)
let counter = Counter(label: "journey")
let output = greet(greeting, counter: counter)
print(output)
print("done \(square(counter.value))")
