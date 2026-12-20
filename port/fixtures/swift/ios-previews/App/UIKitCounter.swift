import UIKit

final class UIKitCounterController: UIViewController {
    private let label = UILabel()
    private var count = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        label.text = "Taps: 0"
        label.accessibilityIdentifier = "taps"
        var configuration = UIButton.Configuration.filled()
        configuration.title = "Tap me"
        let button = UIButton(configuration: configuration, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            count += 1
            label.text = "Taps: \(count)"
        })
        button.accessibilityIdentifier = "tap-button"
        let scroll = UIScrollView()
        let stack = UIStackView(arrangedSubviews: [label, button] + (1...30).map { index in
            let row = UILabel()
            row.text = "Row \(index)"
            return row
        })
        stack.axis = .vertical
        stack.spacing = 12
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        view.addSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -20),
            stack.centerXAnchor.constraint(equalTo: scroll.frameLayoutGuide.centerXAnchor),
        ])
    }
}

#Preview("UIKit counter") {
    UIKitCounterController()
}
